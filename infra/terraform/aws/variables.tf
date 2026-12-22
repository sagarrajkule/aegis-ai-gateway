variable "region" {
  type    = string
  default = "us-east-1"
}

variable "name" {
  type    = string
  default = "aegis"
}

variable "image_tag" {
  description = "Tag of the gateway/worker/dashboard images in ghcr.io (or your registry)."
  type        = string
  default     = "latest"
}

variable "image_repository" {
  description = "Registry prefix; images are <prefix>/gateway, /worker, /dashboard."
  type        = string
  default     = "ghcr.io/sagarrajkule/aegis-ai-gateway"
}

variable "vpc_cidr" {
  type    = string
  default = "10.40.0.0/16"
}

variable "certificate_arn" {
  description = "ACM certificate for HTTPS on the load balancer. Leave empty for HTTP only (not recommended)."
  type        = string
  default     = ""
}

variable "gateway_hostname" {
  description = "Public hostname covered by certificate_arn and pointed at the ALB (e.g. ai.example.com). Required with certificate_arn."
  type        = string
  default     = ""
  validation {
    condition     = var.certificate_arn == "" || var.gateway_hostname != ""
    error_message = "gateway_hostname is required when certificate_arn is set."
  }
}

variable "gateway_desired_count" {
  type    = number
  default = 2
}

variable "gateway_cpu" {
  type    = number
  default = 512
}

variable "gateway_memory" {
  type    = number
  default = 1024
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "redis_node_type" {
  type    = string
  default = "cache.t4g.medium"
}

variable "provider_secrets" {
  description = "Provider API keys stored in Secrets Manager (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY)."
  type        = map(string)
  default     = {}
  sensitive   = true
}

variable "dashboard_password" {
  type      = string
  sensitive = true
}
