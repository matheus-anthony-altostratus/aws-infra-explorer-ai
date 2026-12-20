import json
import os
from concurrent.futures import ThreadPoolExecutor

import boto3
from botocore.config import Config
from dataclasses import asdict
from models.infra_model import InfrastructureData, GeneratedReport

# Una generación sobre un inventario grande pasa holgadamente del minuto, y el
# read_timeout de botocore son 60s por defecto: cortaba la conexión y reintentaba
# en bucle hasta agotar el tiempo de la Lambda. Con reintentos a 1 para que un
# fallo no multiplique la espera, porque las dos llamadas comparten el
# presupuesto de 900s de la función.
BEDROCK_CONFIG = Config(
    connect_timeout=10,
    read_timeout=300,
    retries={"max_attempts": 1, "mode": "standard"},
)

# max_tokens es el presupuesto TOTAL de salida e incluye los tokens que el modelo
# gasta razonando. Los modelos recientes razonan de forma adaptativa y no se puede
# desactivar, así que con 16384 se agotaba pensando y no llegaba a redactar nada
# (stop_reason=max_tokens con un único bloque "thinking"). Configurable para
# poder ajustarlo sin redesplegar código.
MAX_TOKENS = int(os.environ.get("BEDROCK_MAX_TOKENS", "32768"))


class BedrockGenerator:

    def __init__(self, region_name: str = "eu-west-1", prompts_dir: str = "prompts"):
        bedrock_key = os.environ.get("BEDROCK_AWS_ACCESS_KEY_ID")
        bedrock_secret = os.environ.get("BEDROCK_AWS_SECRET_ACCESS_KEY")
        bedrock_token = os.environ.get("BEDROCK_AWS_SESSION_TOKEN")
        if bedrock_key and bedrock_secret:
            self.bedrock_client = boto3.client(
                "bedrock-runtime",
                region_name=region_name,
                aws_access_key_id=bedrock_key,
                aws_secret_access_key=bedrock_secret,
                aws_session_token=bedrock_token,
                config=BEDROCK_CONFIG,
            )
        else:
            self.bedrock_client = boto3.client(
                "bedrock-runtime", region_name=region_name, config=BEDROCK_CONFIG
            )

        # Se configura por variable de entorno (BEDROCK_MODEL_ID en lambda.tf)
        # para poder cambiar de modelo cuando AWS marque el actual como Legacy
        # sin tener que redesplegar el código.
        self.model_id = os.environ.get("BEDROCK_MODEL_ID", "eu.anthropic.claude-sonnet-5-5")
        self.prompts_dir = prompts_dir

    def _invoke(self, prompt: str) -> str:
        response = self.bedrock_client.invoke_model(
            modelId=self.model_id,
            contentType="application/json",
            accept="application/json",
            body=json.dumps({
                "anthropic_version": "bedrock-2023-05-31",
                "max_tokens": MAX_TOKENS,
                "messages": [
                    {
                        "role": "user",
                        "content": prompt,
                    }
                ],
            }),
        )

        result = json.loads(response["body"].read())

        # Los modelos con razonamiento devuelven varios bloques en "content"
        # (p. ej. "thinking" antes de "text"), así que no se puede dar por hecho
        # que el primero sea la respuesta. Se concatenan solo los de tipo texto.
        blocks = result.get("content") or []
        text = "".join(b.get("text", "") for b in blocks if b.get("type") == "text")

        if result.get("stop_reason") == "max_tokens":
            print("Advertencia: respuesta de Bedrock truncada por max_tokens")

        if not text.strip():
            usage    = result.get("usage") or {}
            thinking = (usage.get("output_tokens_details") or {}).get("thinking_tokens")
            detalle  = (
                f"stop_reason={result.get('stop_reason')}, "
                f"bloques={[b.get('type') for b in blocks]}, "
                f"max_tokens={MAX_TOKENS}, tokens_salida={usage.get('output_tokens')}, "
                f"tokens_razonamiento={thinking}"
            )
            if result.get("stop_reason") == "max_tokens":
                raise RuntimeError(
                    "El modelo agotó su presupuesto de tokens razonando y no llegó a "
                    "redactar el informe. Sube BEDROCK_MAX_TOKENS (variable "
                    f"bedrock_max_tokens en Terraform). Detalle: {detalle}"
                )
            raise RuntimeError(f"Bedrock no devolvió texto. {detalle}")

        return text

    def _load_prompt(self, filename: str, infra: InfrastructureData) -> str:
        prompt_path = os.path.join(self.prompts_dir, filename)
        with open(prompt_path, "r") as f:
            template = f.read()

        # JSON compacto: con indent=2 los espacios se llevaban una parte
        # importante de los tokens de entrada en inventarios grandes, y eso es
        # tiempo de proceso y coste sin aportar nada al modelo.
        infra_json = json.dumps(asdict(infra), separators=(",", ":"), default=str)
        return template.replace("{infrastructure_json}", infra_json)

    def generate_report(self, infra: InfrastructureData) -> GeneratedReport:
        report = GeneratedReport()

        tasks = {
            "documentation": "documentation_prompt.txt",
            "suggestions": "suggestions_prompt.txt",
        }

        def run(item):
            field, prompt_file = item
            try:
                return field, self._invoke(self._load_prompt(prompt_file, infra))
            except Exception as e:
                print(f"  Error al generar {field}: {e}")
                return field, f"Error: No se pudo generar este reporte. Detalle: {e}"

        # En paralelo: son independientes entre sí y encadenarlas duplicaba el
        # tiempo total, que es el recurso escaso dentro de la Lambda.
        print("Generando documentación y sugerencias con IA...")
        with ThreadPoolExecutor(max_workers=len(tasks)) as pool:
            for field, result in pool.map(run, tasks.items()):
                setattr(report, field, result)

        return report

    def export_report(self, report: GeneratedReport, region: str, output_dir: str = "outputs") -> dict:
        os.makedirs(output_dir, exist_ok=True)
        paths = {}

        doc_path = os.path.join(output_dir, f"documentation_{region}.md")
        with open(doc_path, "w") as f:
            f.write(report.documentation)
        paths["documentation"] = doc_path

        suggestions_path = os.path.join(output_dir, f"suggestions_{region}.md")
        with open(suggestions_path, "w") as f:
            f.write(report.suggestions)
        paths["suggestions"] = suggestions_path

        return paths
