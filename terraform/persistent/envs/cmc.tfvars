# Workspace "cmc" — cuenta de salto de Altostratus (775200083508)
#
# Uso SIEMPRE con workspace y var-file explícitos:
#   terraform workspace select cmc
#   aws-vault exec salto -- terraform apply -var-file=envs/cmc.tfvars
#
# El sufijo "cmc" sustituye a "sandbox" porque los nombres de bucket en S3 son
# únicos a nivel global y los de la cuenta original siguen existiendo.
# Resultado: infra-explorer-frontend-cmc e infra-explorer-outputs-cmc

expected_account_id = "775200083508"
environment         = "cmc"
