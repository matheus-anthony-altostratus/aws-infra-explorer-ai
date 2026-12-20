variable "aws_region" {
  default = "eu-west-1"
}

variable "project_name" {
  default = "infra-explorer"
}

variable "environment" {
  default = "sandbox"
}

# Estos los sacas del output del stack persistent
variable "outputs_bucket_name" {
  description = "Nombre del bucket S3 de outputs (del stack persistent)"
  type        = string
}

variable "outputs_bucket_arn" {
  description = "ARN del bucket S3 de outputs (del stack persistent)"
  type        = string
}

variable "notion_token" {
  description = "Token de integración de Notion"
  type        = string
  default     = ""
  sensitive   = true
}

# Los análisis de conexiones son lectura interna del CMC, no documentación de
# cliente, así que no deben caer en la página del cliente. Van todos a una
# única página contenedora nuestra. No es un secreto: es un ID de página.
variable "notion_internal_page_id" {
  description = "ID de la página de Notion donde se publican los análisis internos de conexiones"
  type        = string
  default     = ""
}

# Modelo de Bedrock. AWS marca los modelos como Legacy cada cierto tiempo y
# dejan de responder en cuentas que no los venían usando, así que interesa
# poder cambiarlo sin tocar código: se edita aquí y se aplica.
# El prefijo "eu." mantiene el procesamiento en región europea, que importa
# porque al modelo se le envían inventarios de infraestructura de clientes.
# Para ver los disponibles:
#   aws bedrock list-inference-profiles --region eu-west-1 \
#     --query 'inferenceProfileSummaries[?contains(inferenceProfileId,`claude`)].inferenceProfileId'
variable "bedrock_model_id" {
  description = "Inference profile de Bedrock que usa el generador de documentación"
  type        = string
  default     = "eu.anthropic.claude-sonnet-5-5"
}

# Presupuesto total de tokens de salida por llamada. Incluye los que el modelo
# gasta razonando, que en los modelos recientes es adaptativo y no se puede
# desactivar. Si un informe sale con "agotó su presupuesto razonando", subir.
variable "bedrock_max_tokens" {
  description = "max_tokens por llamada a Bedrock (razonamiento + texto)"
  type        = number
  default     = 32768
}

# URL pública del frontend. Sale del output cloudfront_domain_name del stack
# persistent. Se usa en el callback de Cognito y en el email de invitación.
variable "frontend_url" {
  description = "URL del frontend en CloudFront, con https:// y sin barra final"
  type        = string
}

# Rol de solo lectura que la Lambda asume en las cuentas de cliente.
# Al mover el proyecto a la cuenta de salto esto pasará a ser cct_role_read_only,
# que ya existe en las cuentas de la cartera y confía en la cuenta de salto.
variable "client_reader_role_name" {
  description = "Nombre del rol de lectura a asumir en las cuentas de cliente"
  type        = string
  default     = "infra-explorer-read-only"
}

# Salvaguarda. Si se rellena, el plan aborta cuando las credenciales activas
# no son de esta cuenta. Evita desplegar en la cuenta equivocada y, sobre todo,
# evita que un apply con el perfil incorrecto destroce el state del workspace.
variable "expected_account_id" {
  description = "Cuenta AWS en la que debe desplegarse este workspace. Vacío = sin comprobar"
  type        = string
  default     = ""
}
