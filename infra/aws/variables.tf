variable "environment" {
  type        = string
  description = "Deployment environment (staging | production)"
  default     = "production"
}

variable "aws_region" {
  type        = string
  description = "AWS region (eu-central-1 for EU data residency)"
  default     = "eu-central-1"
}

variable "aws_account_id" {
  type        = string
  description = "Target AWS account ID"
}

variable "private_subnet_ids" {
  type        = list(string)
  description = "Private VPC subnet IDs across at least 2 AZs"
}

variable "db_security_group_ids" {
  type        = list(string)
  description = "Security group IDs allowing ECS tasks -> Postgres 5432"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}

variable "db_allocated_storage_gb" {
  type    = number
  default = 50
}

variable "db_max_allocated_storage_gb" {
  type    = number
  default = 500
}

variable "ecs_execution_role_arn" {
  type = string
}

variable "ecs_task_role_arn" {
  type = string
}

variable "container_image" {
  type        = string
  description = "ECR image URI pinned by digest"
}

variable "task_cpu" {
  type    = string
  default = "1024"
}

variable "task_memory" {
  type    = string
  default = "2048"
}

variable "app_origin" {
  type    = string
  default = "https://hub.example.com"
}

variable "agent_origin" {
  type    = string
  default = "https://agent.hub.example.com"
}

variable "content_origin_template" {
  type    = string
  default = "https://{label}.hub-content.example.net"
}

variable "allowed_email_domains" {
  type    = string
  default = "example.com"
}

variable "org_name" {
  type    = string
  default = "Example Org"
}

variable "blob_driver" {
  type    = string
  default = "s3"
}

variable "migrate_on_start" {
  type        = bool
  description = "Run Drizzle schema migrations on task start (set false on non-migrator replicas during multi-replica rollouts)"
  default     = true
}

variable "allow_customer_data_class" {
  type        = bool
  description = "Flip to true ONLY after W3.4 Security & Legal sign-off"
  default     = false
}

variable "database_url_secret_arn" {
  type = string
}

variable "cf_access_issuer_secret_arn" {
  type = string
}

variable "cf_access_aud_secret_arn" {
  type = string
}
