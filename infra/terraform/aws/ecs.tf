locals {
  redis_url    = "rediss://${aws_memorydb_cluster.redis.cluster_endpoint[0].address}:${aws_memorydb_cluster.redis.cluster_endpoint[0].port}"
  database_url = "postgres://aegis:${random_password.db.result}@${aws_db_instance.postgres.address}:5432/aegis?sslmode=no-verify"
  common_env = [
    { name = "NODE_ENV", value = "production" },
    { name = "REDIS_URL", value = local.redis_url },
  ]
  provider_secret_names = keys(nonsensitive(var.provider_secrets))
  gateway_base_url      = var.certificate_arn == "" ? "http://${aws_lb.main.dns_name}" : "https://${var.gateway_hostname}"
}

resource "aws_secretsmanager_secret" "app" {
  name                    = "${var.name}/app"
  recovery_window_in_days = 7
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode(merge(var.provider_secrets, {
    DATABASE_URL             = local.database_url
    ADMIN_API_KEY            = random_password.admin.result
    DASHBOARD_PASSWORD       = var.dashboard_password
    DASHBOARD_SESSION_SECRET = random_password.session.result
  }))
}

resource "aws_cloudwatch_log_group" "main" {
  name              = "/ecs/${var.name}"
  retention_in_days = 30
}

resource "aws_ecs_cluster" "main" {
  name = var.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
}

data "aws_iam_policy_document" "assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${var.name}-execution"
  assume_role_policy = data.aws_iam_policy_document.assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "secrets" {
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [aws_secretsmanager_secret.app.arn] }]
  })
}

locals {
  secret = aws_secretsmanager_secret.app.arn
  services = {
    gateway = {
      port   = 8080
      cpu    = var.gateway_cpu
      memory = var.gateway_memory
      count  = var.gateway_desired_count
      env    = [{ name = "PORT", value = "8080" }]
      secrets = concat(
        [for k in ["DATABASE_URL", "ADMIN_API_KEY"] : { name = k, valueFrom = "${local.secret}:${k}::" }],
        [for k in local.provider_secret_names : { name = k, valueFrom = "${local.secret}:${k}::" }],
      )
    }
    worker = {
      port    = 8081
      cpu     = 256
      memory  = 512
      count   = 1
      env     = [{ name = "RUN_MIGRATIONS", value = "false" }]
      secrets = [{ name = "DATABASE_URL", valueFrom = "${local.secret}:DATABASE_URL::" }]
    }
    dashboard = {
      port   = 3000
      cpu    = 256
      memory = 512
      count  = 1
      env    = [{ name = "GATEWAY_URL", value = local.gateway_base_url }]
      secrets = [for k in ["ADMIN_API_KEY", "DASHBOARD_PASSWORD", "DASHBOARD_SESSION_SECRET"] :
      { name = k, valueFrom = "${local.secret}:${k}::" }]
    }
  }
}

resource "aws_ecs_task_definition" "svc" {
  for_each                 = local.services
  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.cpu
  memory                   = each.value.memory
  execution_role_arn       = aws_iam_role.execution.arn
  runtime_platform {
    cpu_architecture        = "ARM64"
    operating_system_family = "LINUX"
  }
  container_definitions = jsonencode([{
    name         = each.key
    image        = "${var.image_repository}/${each.key}:${var.image_tag}"
    essential    = true
    portMappings = [{ containerPort = each.value.port }]
    environment  = concat(local.common_env, each.value.env)
    secrets      = each.value.secrets
    healthCheck = {
      command     = ["CMD-SHELL", "wget -qO- http://127.0.0.1:${each.value.port}/healthz || exit 1"]
      interval    = 15
      timeout     = 5
      retries     = 3
      startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.main.name
        awslogs-region        = var.region
        awslogs-stream-prefix = each.key
      }
    }
  }])
}

resource "aws_lb" "main" {
  name               = var.name
  load_balancer_type = "application"
  subnets            = aws_subnet.public[*].id
  security_groups    = [aws_security_group.alb.id]
  idle_timeout       = 300 # long-lived SSE streams
}

resource "aws_lb_target_group" "svc" {
  for_each    = { gateway = 8080, dashboard = 3000 }
  name        = "${var.name}-${each.key}"
  port        = each.value
  protocol    = "HTTP"
  target_type = "ip"
  vpc_id      = aws_vpc.main.id
  health_check {
    path    = each.key == "gateway" ? "/readyz" : "/healthz"
    matcher = "200"
  }
  deregistration_delay = 30
}

resource "aws_lb_listener" "http" {
  load_balancer_arn = aws_lb.main.arn
  port              = 80
  protocol          = "HTTP"
  default_action {
    type             = var.certificate_arn == "" ? "forward" : "redirect"
    target_group_arn = var.certificate_arn == "" ? aws_lb_target_group.svc["gateway"].arn : null
    dynamic "redirect" {
      for_each = var.certificate_arn == "" ? [] : [1]
      content {
        port        = "443"
        protocol    = "HTTPS"
        status_code = "HTTP_301"
      }
    }
  }
}

resource "aws_lb_listener" "https" {
  count             = var.certificate_arn == "" ? 0 : 1
  load_balancer_arn = aws_lb.main.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn
  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.svc["gateway"].arn
  }
}

# The dashboard is served on the same ALB under the "dashboard." host prefix.
resource "aws_lb_listener_rule" "dashboard" {
  listener_arn = var.certificate_arn == "" ? aws_lb_listener.http.arn : aws_lb_listener.https[0].arn
  priority     = 10
  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.svc["dashboard"].arn
  }
  condition {
    host_header { values = ["dashboard.*"] }
  }
}

resource "aws_ecs_service" "svc" {
  for_each                          = local.services
  name                              = each.key
  cluster                           = aws_ecs_cluster.main.id
  task_definition                   = aws_ecs_task_definition.svc[each.key].arn
  desired_count                     = each.value.count
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = contains(["gateway", "dashboard"], each.key) ? 60 : null
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.services.id]
  }
  dynamic "load_balancer" {
    for_each = contains(["gateway", "dashboard"], each.key) ? [1] : []
    content {
      target_group_arn = aws_lb_target_group.svc[each.key].arn
      container_name   = each.key
      container_port   = each.value.port
    }
  }
  lifecycle { ignore_changes = [desired_count] }
}

resource "aws_appautoscaling_target" "gateway" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.svc["gateway"].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.gateway_desired_count
  max_capacity       = var.gateway_desired_count * 10
}

resource "aws_appautoscaling_policy" "gateway_cpu" {
  name               = "${var.name}-gateway-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.gateway.service_namespace
  resource_id        = aws_appautoscaling_target.gateway.resource_id
  scalable_dimension = aws_appautoscaling_target.gateway.scalable_dimension
  target_tracking_scaling_policy_configuration {
    target_value = 60
    predefined_metric_specification { predefined_metric_type = "ECSServiceAverageCPUUtilization" }
  }
}
