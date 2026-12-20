# --- Bucket Frontend (HTML/CSS/JS estáticos) ---
resource "aws_s3_bucket" "frontend" {
  bucket        = "${var.project_name}-frontend-${var.environment}"
  force_destroy = true

  # Corta el plan en seco si el perfil AWS activo apunta a otra cuenta.
  lifecycle {
    precondition {
      condition = var.expected_account_id == "" || data.aws_caller_identity.current.account_id == var.expected_account_id
      error_message = join("", [
        "Cuenta AWS incorrecta. Credenciales activas: ",
        data.aws_caller_identity.current.account_id,
        ". Este workspace ('", terraform.workspace, "') espera: ",
        var.expected_account_id,
        ". Revisa el perfil de aws-vault y el workspace seleccionado."
      ])
    }
  }
}

resource "aws_s3_bucket_public_access_block" "frontend" {
  bucket                  = aws_s3_bucket.frontend.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

# --- Bucket Outputs (resultados de análisis) ---
resource "aws_s3_bucket" "outputs" {
  bucket        = "${var.project_name}-outputs-${var.environment}"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "outputs" {
  bucket                  = aws_s3_bucket.outputs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "outputs" {
  bucket = aws_s3_bucket.outputs.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

resource "aws_s3_bucket_lifecycle_configuration" "outputs" {
  bucket = aws_s3_bucket.outputs.id

  rule {
    id     = "expire-after-30-days"
    status = "Enabled"

    filter {}

    expiration {
      days = 30
    }
  }

}

resource "aws_s3_bucket_cors_configuration" "outputs" {
  bucket = aws_s3_bucket.outputs.id

  cors_rule {
    allowed_headers = ["*"]
    allowed_methods = ["GET"]
    # Se deriva de la distribución de este mismo stack: al desplegar en otra
    # cuenta se ajusta solo, sin tener que tocar la URL a mano.
    allowed_origins = ["https://${aws_cloudfront_distribution.main.domain_name}"]
    max_age_seconds = 3600
  }
}
