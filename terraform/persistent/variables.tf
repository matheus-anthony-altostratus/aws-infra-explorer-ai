variable "aws_region" {
  default = "eu-west-1"
}

variable "project_name" {
  default = "infra-explorer"
}

variable "environment" {
  default = "sandbox"
}

# Salvaguarda. Si se rellena, el plan aborta cuando las credenciales activas
# no son de esta cuenta. Ver terraform/variables.tf para el detalle.
variable "expected_account_id" {
  description = "Cuenta AWS en la que debe desplegarse este workspace. Vacío = sin comprobar"
  type        = string
  default     = ""
}
