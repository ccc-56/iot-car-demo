terraform {
  required_version = ">= 1.5"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "iot-lab" }
  }
}

variable "region" {
  type    = string
  default = "ap-southeast-1"
}

variable "vin" {
  type    = string
  default = "iotlab-car-001"
}

locals {
  name       = "iotlab"
  account_id = data.aws_caller_identity.current.account_id
  web_dir    = "${path.module}/../web"
  iot_arn    = "arn:aws:iot:${var.region}:${local.account_id}"
}

data "aws_caller_identity" "current" {}

data "aws_iot_endpoint" "ats" {
  endpoint_type = "iot:Data-ATS"
}

# ---------- 数据层：车辆轨迹表（TTL 1 天自动过期） ----------
resource "aws_dynamodb_table" "telemetry" {
  name         = "${local.name}-car-telemetry"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "vin"
  range_key    = "ts"

  attribute {
    name = "vin"
    type = "S"
  }
  attribute {
    name = "ts"
    type = "N"
  }
  ttl {
    attribute_name = "expire_at"
    enabled        = true
  }
}

# ---------- 设备：一辆车 = 一个 Thing（自带 Classic Shadow） ----------
resource "aws_iot_thing" "car" {
  name = var.vin
}

# ---------- Rules Engine：vehicle/+/telemetry -> DynamoDB ----------
resource "aws_iam_role" "rule" {
  name = "${local.name}-rule-role"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "iot.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "rule" {
  role = aws_iam_role.rule.id
  name = "ddb-put"
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "dynamodb:PutItem", Resource = aws_dynamodb_table.telemetry.arn }]
  })
}

resource "aws_iot_topic_rule" "gps" {
  name        = "${local.name}_car_gps"
  enabled     = true
  sql_version = "2016-03-23"
  sql         = "SELECT *, topic(2) AS vin, timestamp() AS ts, floor(timestamp() / 1000) + 86400 AS expire_at FROM 'vehicle/+/telemetry'"

  dynamodbv2 {
    role_arn = aws_iam_role.rule.arn
    put_item {
      table_name = aws_dynamodb_table.telemetry.name
    }
  }
}

# ---------- 浏览器身份：Cognito 匿名身份 -> 最小权限临时凭证 ----------
resource "aws_cognito_identity_pool" "web" {
  identity_pool_name               = "${local.name}_car_demo"
  allow_unauthenticated_identities = true
  allow_classic_flow               = false
}

resource "aws_iam_role" "web" {
  name = "${local.name}-web-unauth-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = "cognito-identity.amazonaws.com" }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals             = { "cognito-identity.amazonaws.com:aud" = aws_cognito_identity_pool.web.id }
        "ForAnyValue:StringLike" = { "cognito-identity.amazonaws.com:amr" = "unauthenticated" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "web" {
  role = aws_iam_role.web.id
  name = "car-demo"
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "iot:Connect", Resource = "${local.iot_arn}:client/${local.name}-*" },
      {
        Effect = "Allow", Action = ["iot:Publish", "iot:Receive"],
        Resource = [
          "${local.iot_arn}:topic/vehicle/${var.vin}/telemetry",
          "${local.iot_arn}:topic/$aws/things/${var.vin}/shadow/*",
        ]
      },
      {
        Effect = "Allow", Action = "iot:Subscribe",
        Resource = [
          "${local.iot_arn}:topicfilter/vehicle/*",
          "${local.iot_arn}:topicfilter/$aws/things/${var.vin}/shadow/*",
        ]
      },
      { Effect = "Allow", Action = "dynamodb:Query", Resource = aws_dynamodb_table.telemetry.arn },
    ]
  })
}

resource "aws_cognito_identity_pool_roles_attachment" "web" {
  identity_pool_id = aws_cognito_identity_pool.web.id
  roles            = { unauthenticated = aws_iam_role.web.arn }
}

# ---------- 前端托管：私有 S3 + CloudFront (OAC) ----------
resource "aws_s3_bucket" "web" {
  bucket        = "${local.name}-car-demo-${local.account_id}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "web" {
  bucket                  = aws_s3_bucket.web.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

locals {
  mime      = { html = "text/html; charset=utf-8", js = "application/javascript; charset=utf-8", css = "text/css; charset=utf-8" }
  web_files = { for f in fileset(local.web_dir, "**") : f => f if f != "config.js" }
  config_js = <<-JS
    window.DEMO_CONFIG = ${jsonencode({
  region         = var.region
  iotEndpoint    = data.aws_iot_endpoint.ats.endpoint_address
  identityPoolId = aws_cognito_identity_pool.web.id
  table          = aws_dynamodb_table.telemetry.name
  vin            = var.vin
})};
  JS
}

resource "aws_s3_object" "web" {
  for_each     = local.web_files
  bucket       = aws_s3_bucket.web.id
  key          = each.value
  source       = "${local.web_dir}/${each.value}"
  etag         = filemd5("${local.web_dir}/${each.value}")
  content_type = lookup(local.mime, regex("[^.]+$", each.value), "application/octet-stream")
}

resource "aws_s3_object" "config" {
  bucket       = aws_s3_bucket.web.id
  key          = "config.js"
  content      = local.config_js
  content_type = local.mime.js
}

resource "aws_cloudfront_origin_access_control" "web" {
  name                              = "${local.name}-car-demo"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_distribution" "web" {
  enabled             = true
  default_root_object = "index.html"
  price_class         = "PriceClass_200"
  comment             = "iotlab car demo"

  origin {
    domain_name              = aws_s3_bucket.web.bucket_regional_domain_name
    origin_id                = "s3"
    origin_access_control_id = aws_cloudfront_origin_access_control.web.id
  }

  default_cache_behavior {
    target_origin_id       = "s3"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = "4135ea2d-6df8-44a3-9df3-4b5a84be39ad" # Managed-CachingDisabled
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

resource "aws_s3_bucket_policy" "web" {
  bucket = aws_s3_bucket.web.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.web.arn}/*"
      Condition = { StringEquals = { "AWS:SourceArn" = aws_cloudfront_distribution.web.arn } }
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.web]
}

output "demo_url" {
  value = "https://${aws_cloudfront_distribution.web.domain_name}"
}

output "config_js" {
  description = "本地调试时写入 web/config.js"
  value       = local.config_js
}
