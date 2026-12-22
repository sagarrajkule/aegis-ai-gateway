terraform {
  required_version = ">= 1.9"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.80" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # Configure a remote backend for real deployments, e.g.:
  # backend "s3" { bucket = "my-tf-state" key = "aegis/terraform.tfstate" region = "us-east-1" }
}

provider "aws" {
  region = var.region
  default_tags { tags = { Project = "aegis-ai-gateway", ManagedBy = "terraform" } }
}
