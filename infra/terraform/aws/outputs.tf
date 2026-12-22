output "gateway_url" {
  value = "${var.certificate_arn == "" ? "http" : "https"}://${aws_lb.main.dns_name}/v1"
}

output "load_balancer_dns" {
  description = "Point your gateway hostname and dashboard.<domain> at this ALB."
  value       = aws_lb.main.dns_name
}

output "admin_api_key_secret" {
  description = "Secrets Manager secret holding ADMIN_API_KEY and other runtime secrets."
  value       = aws_secretsmanager_secret.app.name
}
