data "archive_file" "lambda_placeholder" {
  type        = "zip"
  output_path = "${path.module}/lambda_placeholder.zip"

  source {
    content  = "def handler(event, context): return {'statusCode': 200, 'body': 'placeholder'}"
    filename = "lambda_handler.py"
  }
}

resource "aws_lambda_function" "analyzer" {
  function_name = "${var.project_name}-analyzer"
  role          = aws_iam_role.lambda.arn
  handler       = "lambda_handler.handler"
  runtime       = "python3.12"
  timeout       = 900 # máximo de Lambda. Las cuentas grandes pasan de 10 min
  memory_size   = 1024

  filename         = data.archive_file.lambda_placeholder.output_path
  source_code_hash = data.archive_file.lambda_placeholder.output_base64sha256

  environment {
    variables = {
      OUTPUTS_BUCKET          = var.outputs_bucket_name
      ACCOUNTS_TABLE          = aws_dynamodb_table.accounts.name
      HISTORY_TABLE           = aws_dynamodb_table.history.name
      NOTION_TOKEN            = var.notion_token
      NOTION_INTERNAL_PAGE_ID = var.notion_internal_page_id
      COGNITO_USER_POOL_ID    = aws_cognito_user_pool.main.id
      BEDROCK_MODEL_ID        = var.bedrock_model_id
      BEDROCK_MAX_TOKENS      = var.bedrock_max_tokens
      CLIENT_READER_ROLE      = var.client_reader_role_name
    }
  }

  lifecycle {
    ignore_changes = [filename, source_code_hash]
  }
}

# Las invocaciones asíncronas se reintentan 2 veces por defecto. Como el análisis
# se auto-invoca así, un timeout provocaba tres pasadas completas en silencio
# (hasta 45 minutos) y el usuario viendo siempre el mismo mensaje. Un intento.
resource "aws_lambda_function_event_invoke_config" "analyzer" {
  function_name          = aws_lambda_function.analyzer.function_name
  maximum_retry_attempts = 0
}

resource "aws_lambda_permission" "apigw" {
  statement_id  = "AllowAPIGatewayInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.analyzer.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.main.execution_arn}/*/*"
}
