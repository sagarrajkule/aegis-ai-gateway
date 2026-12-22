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

resource "aws_db_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_instance" "postgres" {
  identifier                   = var.name
  engine                       = "postgres"
  engine_version               = "16"
  instance_class               = var.db_instance_class
  allocated_storage            = 50
  max_allocated_storage        = 500
  storage_encrypted            = true
  db_name                      = "aegis"
  username                     = "aegis"
  password                     = random_password.db.result
  db_subnet_group_name         = aws_db_subnet_group.main.name
  vpc_security_group_ids       = [aws_security_group.data.id]
  multi_az                     = true
  backup_retention_period      = 7
  deletion_protection          = true
  skip_final_snapshot          = false
  final_snapshot_identifier    = "${var.name}-final"
  performance_insights_enabled = true
}

# ElastiCache does not ship the RediSearch module, so the semantic cache uses Amazon MemoryDB,
# which supports vector search (FT.*) natively.
resource "aws_memorydb_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_memorydb_cluster" "redis" {
  name                   = var.name
  node_type              = replace(var.redis_node_type, "cache.", "db.")
  engine_version         = "7.1"
  num_shards             = 1
  num_replicas_per_shard = 1
  acl_name               = "open-access"
  subnet_group_name      = aws_memorydb_subnet_group.main.name
  security_group_ids     = [aws_security_group.data.id]
  tls_enabled            = true
  data_tiering           = false
}
