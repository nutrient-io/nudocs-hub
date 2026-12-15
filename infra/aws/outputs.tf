output "kms_key_arn" {
  value = aws_kms_key.artifacts.arn
}

output "blobs_bucket_name" {
  value = aws_s3_bucket.blobs.bucket
}

output "rds_endpoint" {
  value = aws_db_instance.postgres.endpoint
}

output "ecs_cluster_arn" {
  value = aws_ecs_cluster.hub.arn
}

output "task_definition_arn" {
  value = aws_ecs_task_definition.hub.arn
}
