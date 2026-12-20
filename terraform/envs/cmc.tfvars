# Workspace "cmc" — cuenta de salto de Altostratus (775200083508)
#
# Uso SIEMPRE con workspace y var-file explícitos:
#   terraform workspace select cmc
#   aws-vault exec salto -- terraform apply -var-file=envs/cmc.tfvars
#
# Los valores marcados como PENDIENTE salen de los outputs del stack persistent,
# que hay que aplicar PRIMERO:
#   cd terraform/persistent
#   terraform workspace select cmc
#   aws-vault exec salto -- terraform apply -var-file=envs/cmc.tfvars
#   terraform output

expected_account_id = "775200083508"
environment         = "cmc"

outputs_bucket_name = "infra-explorer-outputs-cmc"
outputs_bucket_arn  = "arn:aws:s3:::infra-explorer-outputs-cmc"

# PENDIENTE: pegar aquí el cloudfront_domain_name del stack persistent,
# con https:// delante y sin barra final.
frontend_url = "https://do7uywlc5mh9.cloudfront.net"

# Vacío: el token real va a Secrets Manager de la cuenta de salto, en el
# secreto infra-explorer/notion-token
notion_token = ""
# PENDIENTE: página de Notion donde caen los análisis de conexiones. Es lectura
# interna del CMC, no documentación de cliente, por eso NO usa el notion_page_id
# del Service Profile. Crea una página (p. ej. "Análisis de red — CMC"), dale
# acceso a la integración y pega aquí su ID (los 32 caracteres de la URL).
# Mientras esté vacío, el botón "Enviar a Notion" de Conexiones avisa y no envía.
notion_internal_page_id = ""

# Rol estándar de la organización, ya presente en las cuentas de la cartera.
# Verificado en ONCE Servicios ZGZ: confía en arn:aws:iam::775200083508:root
# (la cuenta de salto) y tiene ReadOnlyAccess, ViewOnlyAccess y SecurityAudit.
# Al usarlo no hay que pedir a los clientes que creen ningún rol.
client_reader_role_name = "cct_role_read_only"
