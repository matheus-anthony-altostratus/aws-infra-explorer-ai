#!/bin/bash
set -e

# Despliegue del AWS Infra Explorer AI.
#
# Toda la configuración se lee de los outputs de Terraform, así que el script
# funciona igual en cualquier cuenta sin editar nada. Requiere que los dos
# stacks estén aplicados:
#   terraform/persistent  -> buckets S3 + CloudFront
#   terraform             -> Lambda + API Gateway + Cognito + DynamoDB
#
# Uso: ./scripts/deploy.sh [lambda|frontend|all]

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TF_APP="$PROJECT_ROOT/terraform"
TF_PERSISTENT="$PROJECT_ROOT/terraform/persistent"
BUILD_DIR="$PROJECT_ROOT/build/lambda"
ZIP_FILE="$PROJECT_ROOT/build/lambda.zip"
CONFIG_FILE="$PROJECT_ROOT/frontend/config.js"

MODE="${1:-all}"

# ─── Configuración desde Terraform ───────────────────────────────────────────

tf_out() {
    terraform -chdir="$1" output -raw "$2" 2>/dev/null || true
}

require() {
    if [ -z "$2" ]; then
        echo "❌ No se pudo leer '$1' de los outputs de Terraform."
        echo "   Comprueba que los dos stacks están aplicados:"
        echo "     cd terraform/persistent && terraform apply"
        echo "     cd terraform && terraform apply"
        exit 1
    fi
}

load_config() {
    echo "🔎 Leyendo configuración de Terraform..."

    FUNCTION_NAME=$(tf_out "$TF_APP" lambda_function_name)
    API_URL=$(tf_out "$TF_APP" api_gateway_url)
    CLIENT_ID=$(tf_out "$TF_APP" cognito_client_id)
    ACCOUNT_ID=$(tf_out "$TF_APP" account_id)
    REGION=$(tf_out "$TF_APP" aws_region)
    READER_ROLE=$(tf_out "$TF_APP" client_reader_role_name)
    BUCKET=$(tf_out "$TF_PERSISTENT" frontend_bucket_name)
    DISTRIBUTION_ID=$(tf_out "$TF_PERSISTENT" cloudfront_distribution_id)
    CF_DOMAIN=$(tf_out "$TF_PERSISTENT" cloudfront_domain_name)

    require "lambda_function_name" "$FUNCTION_NAME"
    require "api_gateway_url" "$API_URL"
    require "cognito_client_id" "$CLIENT_ID"
    require "account_id" "$ACCOUNT_ID"
    require "aws_region" "$REGION"
    require "client_reader_role_name" "$READER_ROLE"
    require "frontend_bucket_name" "$BUCKET"
    require "cloudfront_distribution_id" "$DISTRIBUTION_ID"
    require "cloudfront_domain_name" "$CF_DOMAIN"

    FRONTEND_URL="https://$CF_DOMAIN"

    # El workspace decide de qué state se leen los outputs, y por tanto a qué
    # cuenta se despliega. Se muestra siempre para no desplegar a ciegas.
    WS_APP=$(terraform -chdir="$TF_APP" workspace show 2>/dev/null || echo "?")
    WS_PERSISTENT=$(terraform -chdir="$TF_PERSISTENT" workspace show 2>/dev/null || echo "?")

    echo "   workspace    : app=$WS_APP  persistent=$WS_PERSISTENT"
    echo "   cuenta AWS   : $ACCOUNT_ID"
    echo "   región       : $REGION"
    echo "   frontend     : $FRONTEND_URL"
    echo "   rol lectura  : $READER_ROLE"

    if [ "$WS_APP" != "$WS_PERSISTENT" ]; then
        echo ""
        echo "❌ Los dos stacks están en workspaces distintos ($WS_APP vs $WS_PERSISTENT)."
        echo "   Mezclarías recursos de cuentas diferentes. Selecciona el mismo en ambos:"
        echo "     terraform -chdir=terraform workspace select <nombre>"
        echo "     terraform -chdir=terraform/persistent workspace select <nombre>"
        exit 1
    fi
}

generate_config() {
    echo "📝 Generando frontend/config.js..."
    cat > "$CONFIG_FILE" <<EOF
// ATENCIÓN: fichero generado automáticamente por scripts/deploy.sh
// desde los outputs de Terraform. No editar a mano: los cambios se pierden
// en el siguiente despliegue. Está en .gitignore porque su contenido depende
// de la cuenta AWS donde esté desplegado el proyecto.
//
// Para regenerarlo:  ./scripts/deploy.sh frontend
window.APP_CONFIG = {
  apiUrl: "$API_URL",
  cognitoUrl: "https://cognito-idp.$REGION.amazonaws.com",
  clientId: "$CLIENT_ID",
  region: "$REGION",
  accountId: "$ACCOUNT_ID",
  frontendUrl: "$FRONTEND_URL",
  readerRoleName: "$READER_ROLE",
  lambdaRoleArn: "arn:aws:iam::$ACCOUNT_ID:role/infra-explorer-lambda-role",
};
EOF
}

# ─── Lambda ──────────────────────────────────────────────────────────────────

deploy_lambda() {
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  🐍 LAMBDA"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    echo "🧹 Limpiando build anterior..."
    rm -rf "$BUILD_DIR" "$ZIP_FILE"
    mkdir -p "$BUILD_DIR"

    echo "📂 Copiando código fuente..."
    cp "$PROJECT_ROOT/src/lambda_handler.py" "$BUILD_DIR/"
    cp -r "$PROJECT_ROOT/src/core"       "$BUILD_DIR/"
    cp -r "$PROJECT_ROOT/src/extractors" "$BUILD_DIR/"
    cp -r "$PROJECT_ROOT/src/generators" "$BUILD_DIR/"
    cp -r "$PROJECT_ROOT/src/models"     "$BUILD_DIR/"
    cp -r "$PROJECT_ROOT/prompts"        "$BUILD_DIR/"

    echo "📦 Instalando dependencias Python..."
    pip3 install markdown -t "$BUILD_DIR" --quiet

    echo "🗜️  Creando ZIP..."
    cd "$BUILD_DIR"
    zip -r "$ZIP_FILE" . -x "*.pyc" "__pycache__/*" --quiet
    cd "$PROJECT_ROOT"

    echo "🚀 Subiendo código a Lambda..."
    aws lambda update-function-code \
        --function-name "$FUNCTION_NAME" \
        --zip-file "fileb://$ZIP_FILE" \
        --no-cli-pager > /dev/null

    echo "✅ Lambda desplegada: $FUNCTION_NAME"
}

# ─── Frontend ────────────────────────────────────────────────────────────────

deploy_frontend() {
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  🌐 FRONTEND"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"

    generate_config

    echo "📤 Sincronizando archivos con S3..."
    aws s3 sync "$PROJECT_ROOT/frontend/" "s3://$BUCKET/" --delete \
        --exclude ".DS_Store" --exclude "*/.DS_Store"

    echo "🔄 Invalidando caché de CloudFront..."
    aws cloudfront create-invalidation \
        --distribution-id "$DISTRIBUTION_ID" \
        --paths "/*" \
        --no-cli-pager \
        --output text \
        --query 'Invalidation.Status' > /dev/null

    echo "✅ Frontend desplegado: $FRONTEND_URL"
}

# ─── Main ────────────────────────────────────────────────────────────────────

load_config

case "$MODE" in
    lambda)
        deploy_lambda
        ;;
    frontend)
        deploy_frontend
        ;;
    all)
        deploy_lambda
        deploy_frontend
        ;;
    *)
        echo "Uso: ./scripts/deploy.sh [lambda|frontend|all]"
        echo "  lambda   — solo código Python de la Lambda"
        echo "  frontend — genera config.js + sube a S3 + invalida CloudFront"
        echo "  all      — ambos (por defecto)"
        exit 1
        ;;
esac

echo ""
echo "🎉 Deploy finalizado."
