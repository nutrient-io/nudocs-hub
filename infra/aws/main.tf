# AWS Deployment Blueprint (ECS Fargate + RDS Postgres Multi-AZ + S3 KMS)
# Reference Terraform module for running NuDocs Hub on AWS with S3 KMS encryption.

terraform {
  required_version = ">= 1.7.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.60"
    }
  }
}

locals {
  name_prefix = "hub-${var.environment}"
  common_tags = {
    Service     = "artifact-hub"
    Environment = var.environment
    ManagedBy   = "terraform"
    DataClasses = var.allow_customer_data_class ? "working,confidential,customer" : "working,confidential"
  }
}

# ---- Per-deployment KMS CMK for S3 blobs & RDS storage ----
resource "aws_kms_key" "artifacts" {
  description             = "Artifact Hub (${var.environment}) encryption key for S3 blobs and RDS"
  deletion_window_in_days = 30
  enable_key_rotation     = true
  tags                    = local.common_tags
}

resource "aws_kms_alias" "artifacts" {
  name          = "alias/${local.name_prefix}-artifacts"
  target_key_id = aws_kms_key.artifacts.key_id
}

# ---- Private, KMS-encrypted, TLS-only S3 Bucket for content-addressed blobs ----
resource "aws_s3_bucket" "blobs" {
  bucket = "${local.name_prefix}-blobs-${var.aws_account_id}"
  tags   = local.common_tags
}

resource "aws_s3_bucket_public_access_block" "blobs" {
  bucket                  = aws_s3_bucket.blobs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "blobs" {
  bucket = aws_s3_bucket.blobs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.artifacts.arn
    }
    bucket_key_enabled = true
  }
}

resource "aws_s3_bucket_versioning" "blobs" {
  bucket = aws_s3_bucket.blobs.id
  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "blobs" {
  bucket = aws_s3_bucket.blobs.id
  rule {
    id     = "abort-incomplete-multipart"
    status = "Enabled"
    abort_incomplete_multipart_upload {
      days_after_initiation = 2
    }
  }
}

# ---- RDS PostgreSQL 16 Multi-AZ (transaction-mode pooling via RDS Proxy) ----
resource "aws_db_subnet_group" "postgres" {
  name       = "${local.name_prefix}-db-subnets"
  subnet_ids = var.private_subnet_ids
  tags       = local.common_tags
}

resource "aws_db_instance" "postgres" {
  identifier                  = "${local.name_prefix}-pg16"
  engine                      = "postgres"
  engine_version              = "16.4"
  instance_class              = var.db_instance_class
  allocated_storage           = var.db_allocated_storage_gb
  max_allocated_storage       = var.db_max_allocated_storage_gb
  storage_type                = "gp3"
  storage_encrypted           = true
  kms_key_id                  = aws_kms_key.artifacts.arn
  db_name                     = "artifact_hub"
  username                    = "artifact_hub"
  manage_master_user_password = true
  multi_az                    = var.environment == "production"
  db_subnet_group_name        = aws_db_subnet_group.postgres.name
  vpc_security_group_ids      = var.db_security_group_ids
  backup_retention_period     = 14
  deletion_protection         = var.environment == "production"
  skip_final_snapshot         = var.environment != "production"
  tags                        = local.common_tags
}

# ---- ECS Fargate Cluster & Service (dual-hostname ALB: PUBLIC_ORIGIN + AGENT_ORIGIN + content wildcard) ----
resource "aws_ecs_cluster" "hub" {
  name = "${local.name_prefix}-cluster"
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  tags = local.common_tags
}

resource "aws_cloudwatch_log_group" "hub" {
  name              = "/ecs/${local.name_prefix}"
  retention_in_days = 90
  kms_key_id        = aws_kms_key.artifacts.arn
  tags              = local.common_tags
}

resource "aws_ecs_task_definition" "hub" {
  family                   = local.name_prefix
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = var.task_cpu
  memory                   = var.task_memory
  execution_role_arn       = var.ecs_execution_role_arn
  task_role_arn            = var.ecs_task_role_arn

  container_definitions = jsonencode([
    {
      name      = "artifact-hub"
      image     = var.container_image
      essential = true
      portMappings = [
        { containerPort = 3000, protocol = "tcp" }
      ]
      environment = [
        { name = "NODE_ENV", value = "production" },
        { name = "HOST", value = "0.0.0.0" },
        { name = "PORT", value = "3000" },
        { name = "AUTH_MODE", value = "cloudflare-access" },
        { name = "APP_ORIGIN", value = var.app_origin },
        { name = "AGENT_ORIGIN", value = var.agent_origin },
        { name = "CONTENT_ORIGIN_TEMPLATE", value = var.content_origin_template },
        { name = "ALLOWED_EMAIL_DOMAINS", value = var.allowed_email_domains },
        { name = "ORG_NAME", value = var.org_name },
        { name = "BLOB_DRIVER", value = var.blob_driver },
        { name = "BUCKET_NAME", value = aws_s3_bucket.blobs.bucket },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "AWS_ENDPOINT_URL_S3", value = "https://s3.${var.aws_region}.amazonaws.com" },
        { name = "MIGRATE_ON_START", value = var.migrate_on_start ? "1" : "0" },
        { name = "ALLOW_CUSTOMER_DATA_CLASS", value = var.allow_customer_data_class ? "1" : "0" }
      ]
      secrets = [
        { name = "DATABASE_URL", valueFrom = var.database_url_secret_arn },
        { name = "CF_ACCESS_ISSUER", valueFrom = var.cf_access_issuer_secret_arn },
        { name = "CF_ACCESS_AUD", valueFrom = var.cf_access_aud_secret_arn }
      ]
      healthCheck = {
        command     = ["CMD-SHELL", "wget -qO- http://127.0.0.1:3000/healthz || exit 1"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 20
      }
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.hub.name
          "awslogs-region"        = var.aws_region
          "awslogs-stream-prefix" = "hub"
        }
      }
    }
  ])

  tags = local.common_tags
}
