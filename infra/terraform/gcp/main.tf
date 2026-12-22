terraform {
  required_version = ">= 1.6"
  required_providers {
    google = { source = "hashicorp/google", version = "~> 6.14" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # backend "gcs" { bucket = "my-tf-state" prefix = "aegis" }
}

provider "google" {
  project = var.project_id
  region  = var.region
}

variable "project_id" { type = string }

variable "region" {
  type    = string
  default = "us-central1"
}

variable "name" {
  type    = string
  default = "aegis"
}

variable "image_repository" {
  description = "Registry prefix; images are <prefix>/gateway, /worker, /dashboard (Artifact Registry recommended)."
  type        = string
}

variable "image_tag" {
  type    = string
  default = "latest"
}

variable "provider_secrets" {
  description = "Provider API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "dashboard_password" {
  type      = string
  sensitive = true
}

variable "gateway_max_instances" {
  type    = number
  default = 20
}

locals {
  services = ["sqladmin.googleapis.com", "run.googleapis.com", "redis.googleapis.com", "secretmanager.googleapis.com", "servicenetworking.googleapis.com", "vpcaccess.googleapis.com"]
}

resource "google_project_service" "apis" {
  for_each           = toset(local.services)
  service            = each.value
  disable_on_destroy = false
}

# ---------- Network ----------
resource "google_compute_network" "main" {
  name                    = var.name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "main" {
  name                     = var.name
  network                  = google_compute_network.main.id
  region                   = var.region
  ip_cidr_range            = "10.50.0.0/20"
  private_ip_google_access = true
}

resource "google_compute_global_address" "private_services" {
  name          = "${var.name}-private-services"
  purpose       = "VPC_PEERING"
  address_type  = "INTERNAL"
  prefix_length = 16
  network       = google_compute_network.main.id
}

resource "google_service_networking_connection" "private" {
  network                 = google_compute_network.main.id
  service                 = "servicenetworking.googleapis.com"
  reserved_peering_ranges = [google_compute_global_address.private_services.name]
  depends_on              = [google_project_service.apis]
}

# ---------- Data ----------
resource "random_password" "db" {
  length  = 32
  special = false
}

resource "random_password" "admin" {
  length  = 48
  special = false
}

resource "random_password" "session" {
  length  = 48
  special = false
}

resource "google_sql_database_instance" "pg" {
  name                = var.name
  database_version    = "POSTGRES_16"
  region              = var.region
  deletion_protection = true
  settings {
    tier              = "db-custom-2-7680"
    availability_type = "REGIONAL"
    disk_autoresize   = true
    ip_configuration {
      ipv4_enabled    = false
      private_network = google_compute_network.main.id
    }
    backup_configuration {
      enabled                        = true
      point_in_time_recovery_enabled = true
    }
    insights_config { query_insights_enabled = true }
  }
  depends_on = [google_service_networking_connection.private]
}

resource "google_sql_database" "aegis" {
  name     = "aegis"
  instance = google_sql_database_instance.pg.name
}

resource "google_sql_user" "aegis" {
  name     = "aegis"
  instance = google_sql_database_instance.pg.name
  password = random_password.db.result
}

# Memorystore for Redis 7.2 supports vector search (FT.*) for the semantic cache.
resource "google_redis_instance" "cache" {
  name               = var.name
  tier               = "STANDARD_HA"
  memory_size_gb     = 5
  redis_version      = "REDIS_7_2"
  region             = var.region
  authorized_network = google_compute_network.main.id
  connect_mode       = "PRIVATE_SERVICE_ACCESS"
  depends_on         = [google_service_networking_connection.private]
}

data "google_project" "current" {}

# ---------- Secrets ----------
locals {
  secret_values = merge(nonsensitive(var.provider_secrets), {
    DATABASE_URL             = "postgres://aegis:${random_password.db.result}@${google_sql_database_instance.pg.private_ip_address}:5432/aegis"
    ADMIN_API_KEY            = random_password.admin.result
    DASHBOARD_PASSWORD       = nonsensitive(var.dashboard_password)
    DASHBOARD_SESSION_SECRET = random_password.session.result
  })
  provider_secret_names = keys(nonsensitive(var.provider_secrets))
  # Names only; derived separately so for_each does not inherit the values' sensitivity.
  secret_names = toset(concat(local.provider_secret_names, ["DATABASE_URL", "ADMIN_API_KEY", "DASHBOARD_PASSWORD", "DASHBOARD_SESSION_SECRET"]))
  # Cloud Run deterministic service URL (avoids a dependency cycle between services).
  gateway_url = "https://${var.name}-gateway-${data.google_project.current.number}.${var.region}.run.app"
  redis_url   = "redis://${google_redis_instance.cache.host}:${google_redis_instance.cache.port}"
}

resource "google_secret_manager_secret" "s" {
  for_each  = local.secret_names
  secret_id = "${var.name}-${lower(replace(each.key, "_", "-"))}"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "s" {
  for_each    = google_secret_manager_secret.s
  secret      = each.value.id
  secret_data = local.secret_values[each.key]
}

resource "google_service_account" "run" {
  account_id   = "${var.name}-run"
  display_name = "AegisAI Cloud Run services"
}

resource "google_secret_manager_secret_iam_member" "access" {
  for_each  = google_secret_manager_secret.s
  secret_id = each.value.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.run.email}"
}

# ---------- Cloud Run ----------
locals {
  run = {
    gateway = {
      port    = 8080, min = 1, max = var.gateway_max_instances, public = true, cpu_idle = true
      env     = { NODE_ENV = "production", REDIS_URL = local.redis_url }
      secrets = concat(["DATABASE_URL", "ADMIN_API_KEY"], local.provider_secret_names)
    }
    # The worker consumes a stream continuously: always-on CPU, exactly one instance.
    worker = {
      port    = 8081, min = 1, max = 1, public = false, cpu_idle = false
      env     = { NODE_ENV = "production", REDIS_URL = local.redis_url, RUN_MIGRATIONS = "false", WORKER_PORT = "8081" }
      secrets = ["DATABASE_URL"]
    }
    dashboard = {
      port    = 3000, min = 0, max = 3, public = true, cpu_idle = true
      env     = { NODE_ENV = "production" }
      secrets = ["ADMIN_API_KEY", "DASHBOARD_PASSWORD", "DASHBOARD_SESSION_SECRET"]
    }
  }
}

resource "google_cloud_run_v2_service" "svc" {
  for_each            = local.run
  name                = "${var.name}-${each.key}"
  location            = var.region
  ingress             = each.value.public ? "INGRESS_TRAFFIC_ALL" : "INGRESS_TRAFFIC_INTERNAL_ONLY"
  deletion_protection = false

  template {
    service_account = google_service_account.run.email
    timeout         = "900s"
    scaling {
      min_instance_count = each.value.min
      max_instance_count = each.value.max
    }
    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.main.id
        subnetwork = google_compute_subnetwork.main.id
      }
    }
    containers {
      image = "${var.image_repository}/${each.key}:${var.image_tag}"
      ports { container_port = each.value.port }
      resources {
        limits            = { cpu = "1", memory = "1Gi" }
        cpu_idle          = each.value.cpu_idle
        startup_cpu_boost = true
      }
      dynamic "env" {
        for_each = each.key == "dashboard" ? merge(each.value.env, { GATEWAY_URL = local.gateway_url }) : each.value.env
        content {
          name  = env.key
          value = env.value
        }
      }
      dynamic "env" {
        for_each = toset(each.value.secrets)
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.s[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
      startup_probe {
        http_get { path = "/healthz" }
        period_seconds    = 5
        failure_threshold = 12
      }
      liveness_probe {
        http_get { path = "/healthz" }
        period_seconds = 15
      }
    }
  }
  depends_on = [google_secret_manager_secret_version.s, google_secret_manager_secret_iam_member.access]
}

resource "google_cloud_run_v2_service_iam_member" "public" {
  for_each = { for k, v in local.run : k => v if v.public }
  name     = google_cloud_run_v2_service.svc[each.key].name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

output "gateway_url" {
  value = "${google_cloud_run_v2_service.svc["gateway"].uri}/v1"
}

output "dashboard_url" {
  value = google_cloud_run_v2_service.svc["dashboard"].uri
}
