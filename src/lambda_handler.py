import base64
import json
import os
import re
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import boto3
from boto3.dynamodb.conditions import Attr
from core.session_manager import SessionManager
from core.orchestrator import InfraOrchestrator
from generators.bedrock_generator import BedrockGenerator

s3_client      = boto3.client("s3")
lambda_client  = boto3.client("lambda")
dynamodb       = boto3.resource("dynamodb")
secrets_client = boto3.client("secretsmanager")

OUTPUTS_BUCKET = os.environ["OUTPUTS_BUCKET"]
FUNCTION_NAME  = os.environ.get("AWS_LAMBDA_FUNCTION_NAME", "")
ACCOUNTS_TABLE = os.environ.get("ACCOUNTS_TABLE", "infra-explorer-accounts")
HISTORY_TABLE  = os.environ.get("HISTORY_TABLE",  "infra-explorer-history")
NOTION_TOKEN        = os.environ.get("NOTION_TOKEN", "")
NOTION_SECRET_NAME  = os.environ.get("NOTION_SECRET_NAME", "infra-explorer/notion-token")
_notion_token_cache = None
# Página contenedora de los análisis internos de conexiones. Deliberadamente
# distinta del notion_page_id del cliente: esto es lectura del CMC, no entregable.
NOTION_INTERNAL_PAGE_ID = os.environ.get("NOTION_INTERNAL_PAGE_ID", "").strip()
COGNITO_USER_POOL_ID = os.environ.get("COGNITO_USER_POOL_ID", "")
# Rol de solo lectura que se asume en la cuenta del cliente. Se configura desde
# Terraform (client_reader_role_name) para poder cambiarlo sin tocar código.
CLIENT_READER_ROLE   = os.environ.get("CLIENT_READER_ROLE", "infra-explorer-read-only")
# Región donde se invoca Bedrock. NO es la región que se analiza: el modelo vive
# donde está desplegada la herramienta. Mezclarlas rompía el análisis de cuentas
# fuera de Europa, porque el perfil de inferencia "eu.*" solo existe en la UE.
BEDROCK_REGION = (
    os.environ.get("BEDROCK_REGION")
    or os.environ.get("AWS_REGION")
    or "eu-west-1"
)
cognito_client       = boto3.client("cognito-idp")

# ─── Router ──────────────────────────────────────────────────────────────────

def handler(event, context):
    if "async_analyze" in event:
        return _run_analysis(event["async_analyze"])
    if "async_multi" in event:
        return _run_multi_analysis(event["async_multi"])

    route_key = event.get("routeKey", "")

    if route_key == "POST /analyze":
        return _handle_analyze(event)
    elif route_key.startswith("GET /status/"):
        return _handle_status(event)
    elif route_key.startswith("GET /download/"):
        return _handle_download(event)
    elif route_key == "GET /history":
        return _handle_history(event)
    elif route_key == "GET /accounts":
        return _handle_accounts_list(event)
    elif route_key == "POST /accounts":
        return _handle_accounts_create(event)
    elif route_key.startswith("PUT /accounts/"):
        return _handle_accounts_update(event)
    elif route_key.startswith("DELETE /accounts/"):
        return _handle_accounts_delete(event)
    elif route_key == "GET /profiles/{group_id}":
        return _handle_profile_get(event)
    elif route_key == "PUT /profiles/{group_id}":
        return _handle_profile_put(event)
    elif route_key == "POST /notion/{s3_prefix}":
        return _handle_notion(event)
    elif route_key == "GET /dashboard":
        return _handle_dashboard(event)
    elif route_key == "GET /alerts":
        return _handle_alerts(event)
    elif route_key == "GET /users":
        return _handle_users_list(event)
    elif route_key == "GET /users/log":
        return _handle_users_log(event)
    elif route_key == "POST /users":
        return _handle_users_create(event)
    elif route_key == "DELETE /users/{email}":
        return _handle_users_delete(event)
    elif route_key == "POST /users/{email}/reset":
        return _handle_users_reset(event)
    else:
        return _response(404, {"error": "Not found"})


# ─── Analyze ─────────────────────────────────────────────────────────────────

def _handle_analyze(event):
    try:
        body       = json.loads(event.get("body", "{}"))

        # Análisis multicuenta: lo marca una lista de objetivos (cuenta + región)
        # o, en el formato anterior, una lista de account_ids.
        es_multi = (
            (isinstance(body.get("targets"), list) and body["targets"])
            or (isinstance(body.get("account_ids"), list) and body["account_ids"])
        )
        if es_multi:
            return _handle_analyze_multi(event, body)

        account_id = body.get("account_id", "").strip()
        region     = body.get("region", "eu-west-1").strip()

        if not account_id or not account_id.isdigit() or len(account_id) != 12:
            return _response(400, {"error": "account_id debe ser un número de 12 dígitos"})

        account_name, group_name, color = _get_account_info(account_id)
        body_email  = body.get("user_email", "").strip()
        user_email  = body_email or _get_user_email(event)
        analysis_id = str(uuid.uuid4())[:8]

        # La carpeta S3 usa account_id + region para sobreescribir siempre
        s3_prefix = f"{account_id}_{region}"

        _save_status(s3_prefix, {"status": "processing", "region": region,
                                "started_at": _now_iso()})

        lambda_client.invoke(
            FunctionName=FUNCTION_NAME,
            InvocationType="Event",
            Payload=json.dumps({
                "async_analyze": {
                    "analysis_id": analysis_id,
                    "s3_prefix":   s3_prefix,
                    "account_id":  account_id,
                    "account_name": account_name,
                    "group_name":  group_name,
                    "color":       color,
                    "region":      region,
                    "user_email":  user_email,
                }
            }),
        )

        return _response(202, {"analysis_id": s3_prefix, "status": "processing"})

    except Exception as e:
        return _response(500, {"error": str(e)})


def _run_analysis(params):
    analysis_id  = params["analysis_id"]
    s3_prefix    = params["s3_prefix"]
    account_id   = params["account_id"]
    account_name = params.get("account_name", account_id)
    group_name   = params.get("group_name", "")
    color        = params.get("color", "#0166ff")
    region       = params["region"]
    user_email   = params.get("user_email", "")

    started     = time.time()
    started_iso = _now_iso()

    def step(label):
        # started_at viaja en cada escritura porque _save_status reemplaza el
        # objeto completo. El frontend lo usa para el cronómetro.
        _save_status(s3_prefix, {"status": "processing", "region": region, "step": label,
                                 "started_at": started_iso,
                                 "elapsed_seconds": round(time.time() - started)})

    try:
        step("🔐 Conectando con la cuenta AWS...")
        role_arn     = f"arn:aws:iam::{account_id}:role/{CLIENT_READER_ROLE}"
        session      = SessionManager(region_name=region, role_arn=role_arn)
        orchestrator = InfraOrchestrator(session=session)

        step("🔍 Extrayendo infraestructura (VPCs, EC2, RDS, ECS, EKS...)...")
        infra      = orchestrator.collect()
        infra_json = orchestrator.export_to_json(infra, output_dir="/tmp")

        # Fase 17 — leer el inventario anterior desde S3 (antes de sobreescribirlo) y calcular el diff
        previous_infra = _get_previous_infra(s3_prefix, region)
        changes        = _compute_infra_diff(previous_infra, infra)

        step("📝 Generando documentación técnica con IA...")
        prompts_dir  = os.path.join(os.path.dirname(__file__), "prompts")
        bedrock      = BedrockGenerator(region_name=BEDROCK_REGION, prompts_dir=prompts_dir)
        report       = bedrock.generate_report(infra)
        report_paths = bedrock.export_report(report, region, output_dir="/tmp")

        step("🏗️ Generando diagrama de arquitectura draw.io...")
        drawio_path = orchestrator.generate_drawio(infra, output_dir="/tmp")

        step("☁️ Subiendo archivos a S3...")
        files = {
            f"infra_{region}.json":       infra_json,
            f"documentation_{region}.md": report_paths["documentation"],
            f"suggestions_{region}.md":   report_paths["suggestions"],
            f"diagram_{region}.drawio":   drawio_path,
        }

        download_urls = {}
        for filename, filepath in files.items():
            s3_key = f"{s3_prefix}/{filename}"
            s3_client.upload_file(filepath, OUTPUTS_BUCKET, s3_key)
            download_urls[filename] = _generate_presigned_url(s3_key)

        health  = _calculate_health_score(infra)
        diagram = _build_diagram_summary(infra)

        _save_status(s3_prefix, {
            "status":        "completed",
            "extraction_errors": orchestrator.errors,
            "account_id":    account_id,
            "account_name":  account_name,
            "group_name":    group_name,
            "color":         color,
            "region":        region,
            "user_email":    user_email,
            "documentation": report.documentation,
            "suggestions":   report.suggestions,
            "downloads":     download_urls,
            "health_score":  health,
            "changes":       changes,
            "diagram":       diagram,
            "timestamp":     _now_iso(),
            "started_at":    started_iso,
            "duration_seconds": round(time.time() - started),
        })

        _save_history({
            "analysis_id":  analysis_id,
            "s3_prefix":    s3_prefix,
            "timestamp":    _now_iso(),
            "account_id":   account_id,
            "account_name": account_name,
            "group_name":   group_name,
            "color":        color,
            "region":       region,
            "user_email":   user_email,
            "status":       "completed",
        })

    except Exception as e:
        _save_status(s3_prefix, {"status": "error", "error": str(e)})


# ─── Fase 26 — Análisis multicuenta ──────────────────────────────────────────

def _valid_region(value):
    """Formato de región AWS: eu-west-1, ap-southeast-2, us-gov-west-1...

    Se valida porque llega del navegador y acaba en el endpoint de boto3.
    """
    return bool(re.fullmatch(r"[a-z]{2}(?:-[a-z]+)+-\d", value or ""))


def _build_targets(body):
    """Normaliza la petición a una lista de objetivos (cuenta + región).

    La unidad de análisis es el par (cuenta, región), no la cuenta: una misma
    cuenta puede tener recursos en varias regiones y estar conectada consigo
    misma a través de ellas (peering entre regiones, peering de TGW).

    Acepta dos formatos:
      - targets: [{"account_id": "...", "region": "..."}]  ← actual
      - account_ids: [...] + region                        ← anterior
    Devuelve (targets, errores).
    """
    raw = body.get("targets")
    if isinstance(raw, list) and raw:
        pairs = [
            (str((t or {}).get("account_id", "")).strip(),
             str((t or {}).get("region", "")).strip())
            for t in raw
        ]
    else:
        fallback = str(body.get("region", "")).strip()
        pairs = [(str(a).strip(), fallback) for a in body.get("account_ids", [])]

    targets, errores, vistos, cache = [], [], set(), {}
    for aid, reg in pairs:
        if not (aid.isdigit() and len(aid) == 12):
            errores.append(f"«{aid}» no es un ID de cuenta de 12 dígitos")
            continue

        if aid not in cache:
            cache[aid] = _find_account(aid) or {}
        item = cache[aid]

        # Sin región explícita se usa la configurada en Cuentas. No hay valor por
        # defecto más allá de eso: analizar una región a ciegas daría un informe
        # vacío con aspecto de correcto.
        if not reg:
            reg = str(item.get("default_region", "")).strip()
        if not _valid_region(reg):
            errores.append(f"La cuenta {aid} no tiene una región válida («{reg}»)")
            continue
        if (aid, reg) in vistos:        # el mismo par dos veces no aporta nada
            continue
        vistos.add((aid, reg))

        targets.append({
            "target_id":    f"{aid}|{reg}",
            "account_id":   aid,
            "account_name": item.get("account_name") or aid,
            "group_name":   item.get("group_name", ""),
            "color":        item.get("color") or "#0166ff",
            "region":       reg,
        })
    return targets, errores


def _handle_analyze_multi(event, body):
    try:
        # Una sola búsqueda en DynamoDB por objetivo: _find_account hace un scan
        # con filtro y esto corre antes de devolver el 202 al navegador.
        accounts, errores = _build_targets(body)

        if len(accounts) < 2:
            detalle = ". ".join(errores)
            return _response(400, {
                "error": "Selecciona al menos 2 objetivos (cuenta + región)."
                         + (f" {detalle}" if detalle else "")
            })

        # La región "principal" solo etiqueta el análisis (carpeta de estado e
        # historial). Cada objetivo se extrae en la suya.
        region     = accounts[0]["region"]
        regions    = sorted({a["region"] for a in accounts})
        user_email = body.get("user_email", "").strip() or _get_user_email(event)
        multi_id   = f"multi_{str(uuid.uuid4())[:8]}"

        _save_status(multi_id, {
            "status":  "processing",
            "type":    "multi",
            "region":  region,
            "regions": regions,
        })

        lambda_client.invoke(
            FunctionName=FUNCTION_NAME,
            InvocationType="Event",
            Payload=json.dumps({
                "async_multi": {
                    "multi_id":   multi_id,
                    "region":     region,
                    "regions":    regions,
                    "accounts":   accounts,
                    "user_email": user_email,
                }
            }),
        )

        return _response(202, {"analysis_id": multi_id, "status": "processing"})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _run_multi_analysis(params):
    multi_id   = params["multi_id"]
    region     = params["region"]
    accounts   = params["accounts"]
    regions    = params.get("regions") or sorted({a.get("region") or region for a in accounts})
    user_email = params.get("user_email", "")

    started     = time.time()
    started_iso = _now_iso()

    def step(label):
        # started_at viaja en cada escritura porque _save_status reemplaza el
        # objeto entero. Es lo que hace que el cronómetro siga siendo exacto
        # aunque se recargue la página a mitad del análisis.
        _save_status(multi_id, {
            "status":          "processing",
            "type":            "multi",
            "region":          region,
            "regions":         regions,
            "step":            label,
            "started_at":      started_iso,
            "elapsed_seconds": round(time.time() - started),
        })

    try:
        collected = []   # un elemento por objetivo (cuenta + región)
        for acc in accounts:
            aid        = acc["account_id"]
            acc_region = acc.get("region") or region
            acc        = {**acc, "region": acc_region,
                          "target_id": acc.get("target_id") or f"{aid}|{acc_region}"}
            step(f"🔍 Extrayendo {acc['account_name']} ({acc_region})...")
            try:
                role_arn = f"arn:aws:iam::{aid}:role/{CLIENT_READER_ROLE}"
                session  = SessionManager(region_name=acc_region, role_arn=role_arn)
                infra    = InfraOrchestrator(session=session).collect()
                collected.append({**acc, "infra": infra, "error": None})
            except Exception as e:
                collected.append({**acc, "infra": None, "error": str(e)})

        step("🔗 Correlacionando conexiones entre cuentas...")
        connections = _correlate_accounts(collected)

        # Las dos llamadas a Bedrock van en paralelo: el resumen corto es el que
        # se lee primero en pantalla, pero no tiene por qué esperar a la larga.
        # El generador se crea AQUÍ, en el hilo principal, y se comparte: los
        # clientes de boto3 sí son thread-safe, pero la sesión por defecto que
        # usa boto3.client() no lo es, y crearlo dentro de cada hilo la compartía.
        step("📝 Generando explicación con IA...")
        generador = _bedrock_generator()
        with ThreadPoolExecutor(max_workers=2) as pool:
            f_resumen   = pool.submit(_multi_resumen,   region, collected, connections, generador)
            f_narrativa = pool.submit(_multi_narrative, region, collected, connections, generador)
            resumen   = f_resumen.result()
            narrative = f_narrativa.result()

        accounts_summary = []
        for c in collected:
            entry = {
                "target_id":    c.get("target_id"),
                "account_id":   c["account_id"],
                "account_name": c["account_name"],
                "color":        c["color"],
                "region":       c.get("region") or region,
            }
            if c["error"]:
                entry["error"] = c["error"]
            else:
                infra = c["infra"]
                entry["summary"] = {
                    "vpcs":             len(infra.vpcs),
                    "transit_gateways": len(infra.transit_gateways),
                    "vpc_peerings":     len(infra.vpc_peerings),
                    "vpn_connections":  len(infra.vpn_connections),
                    "direct_connect":   len(infra.direct_connect_connections),
                }
            accounts_summary.append(entry)

        resultado = {
            "status":      "completed",
            "type":        "multi",
            "region":      region,
            "regions":     regions,
            "accounts":    accounts_summary,
            "connections": connections,
            "resumen":     resumen,
            "narrative":   narrative,
            "user_email":  user_email,
            "group_name":  (accounts[0].get("group_name") if accounts else "") or "",
            "timestamp":   _now_iso(),
            "started_at":  started_iso,
            "duration_seconds": round(time.time() - started),
        }

        # El informe se deja en S3 para poder descargarlo. Antes el análisis
        # multicuenta solo escribía status.json, así que no había nada que bajar
        # y los botones de descarga del Historial apuntaban a un objeto vacío.
        step("☁️ Guardando el informe...")
        resultado["downloads"] = _subir_informe_multi(multi_id, resultado)

        _save_status(multi_id, resultado)

        # En el historial la cuenta puede repetirse (misma cuenta, dos regiones):
        # se listan los IDs sin duplicar y los nombres se etiquetan con su región.
        ids_unicos = list(dict.fromkeys(a["account_id"] for a in accounts))
        etiquetas  = [f"{a['account_name']} ({a.get('region') or region})" for a in accounts]
        _save_history({
            "analysis_id":  multi_id,
            "s3_prefix":    multi_id,
            "timestamp":    _now_iso(),
            "type":         "multi",
            "account_id":   ",".join(ids_unicos),
            "account_name": " + ".join(etiquetas),
            "region":       ", ".join(regions),
            "user_email":   user_email,
            "status":       "completed",
        })
    except Exception as e:
        _save_status(multi_id, {"status": "error", "type": "multi", "error": str(e),
                                "started_at": started_iso,
                                "duration_seconds": round(time.time() - started)})


def _target_of(c):
    """Clave de un objetivo: cuenta + región."""
    return c.get("target_id") or f"{c['account_id']}|{c.get('region', '')}"


def _correlate_accounts(collected):
    """Detecta conexiones cruzando IDs de recursos (sin IA).

    Se indexa por objetivo (cuenta + región), no por cuenta. Indexar por cuenta
    hacía que una misma cuenta analizada en dos regiones colapsara en una sola
    clave: el filtro `a == b` de add() descartaba en silencio sus conexiones
    entre regiones, que son perfectamente válidas (peering de VPC y de TGW
    funcionan entre regiones).
    """
    vpc_owner    = {}    # vpc_id -> target_id
    tgw_owner    = {}    # tgw_id -> target_id (dueño visible en esa región)
    tgw_targets  = {}    # tgw_id -> set(target_id)  ← detecta TGW compartido por RAM

    for c in collected:
        if not c["infra"]:
            continue
        tid = _target_of(c)
        for vpc in c["infra"].vpcs:
            vpc_owner[vpc.resource_id] = tid
        for tgw in c["infra"].transit_gateways:
            tgw_owner.setdefault(tgw.resource_id, tid)
            tgw_targets.setdefault(tgw.resource_id, set()).add(tid)

    # Etiqueta con región: si la misma cuenta sale dos veces, hay que poder
    # distinguir los dos extremos en la tabla de conexiones.
    meta = {
        _target_of(c): {
            "name":       f"{c['account_name']} ({c.get('region', '')})",
            "account_id": c["account_id"],
            "region":     c.get("region", ""),
        }
        for c in collected
    }

    connections = []
    seen        = set()

    def add(a, b, ctype, detail):
        if a == b:                      # mismo objetivo: no es una conexión
            return
        key = tuple(sorted([a, b]) + [ctype, detail])
        if key in seen:
            return
        seen.add(key)
        ma = meta.get(a, {})
        mb = meta.get(b, {})
        connections.append({
            "type":         ctype,
            "from":         a,
            "from_name":    ma.get("name", a),
            "from_region":  ma.get("region", ""),
            "from_account": ma.get("account_id", ""),
            "to":           b,
            "to_name":      mb.get("name", b),
            "to_region":    mb.get("region", ""),
            "to_account":   mb.get("account_id", ""),
            # Estos dos flags son los que hacen legible el resultado: distinguen
            # "otra cuenta" de "otra región de la misma cuenta".
            "cross_region": bool(ma.get("region") and mb.get("region")
                                 and ma["region"] != mb["region"]),
            "same_account": bool(ma.get("account_id")
                                 and ma.get("account_id") == mb.get("account_id")),
            "detail":       detail,
        })

    for c in collected:
        if not c["infra"]:
            continue
        tid = _target_of(c)

        # VPC Peering: si la VPC del otro lado la hemos extraído en otro objetivo
        for p in c["infra"].vpc_peerings:
            for other_vpc in (p.requester_vpc_id, p.accepter_vpc_id):
                owner = vpc_owner.get(other_vpc)
                if owner and owner != tid:
                    add(tid, owner, "VPC Peering", f"{p.requester_vpc_id} ↔ {p.accepter_vpc_id}")

        for tgw in c["infra"].transit_gateways:
            for att in tgw.attachments:
                ref = att.resource_id_ref or ""
                rtype = (att.resource_type or "").lower()

                # Attachment de VPC apuntando a una VPC de otro objetivo
                if ref.startswith("vpc-") or rtype == "vpc":
                    owner = vpc_owner.get(ref)
                    if owner and owner != tid:
                        add(tid, owner, "Transit Gateway",
                            f"TGW {tgw.resource_id} ↔ {ref}")

                # Peering de TGW: el attachment apunta al TGW del otro extremo.
                # Si ese TGW está en el set, la conexión queda confirmada por
                # ambos lados; si no, no se añade nada (sin falsos positivos).
                elif rtype in ("peering", "tgw-peering") or ref.startswith("tgw-"):
                    owner = tgw_owner.get(ref)
                    if owner and owner != tid:
                        # Cada región ve el par en orden inverso (la suya primero).
                        # Se ordenan los IDs para que el detalle sea idéntico desde
                        # los dos lados y la deduplicación de add() lo reconozca.
                        add(tid, owner, "TGW Peering",
                            " ↔ ".join(sorted([tgw.resource_id, ref])))

    # TGW compartido por RAM: el mismo tgw_id aparece en varios objetivos
    for tgw_id, tids in tgw_targets.items():
        tids = sorted(tids)
        for i in range(len(tids)):
            for j in range(i + 1, len(tids)):
                add(tids[i], tids[j], "Transit Gateway", f"TGW compartido {tgw_id}")

    return connections


def _bedrock_generator():
    prompts_dir = os.path.join(os.path.dirname(__file__), "prompts")
    return BedrockGenerator(region_name=BEDROCK_REGION, prompts_dir=prompts_dir)


MULTI_MD   = "conexiones.md"
MULTI_JSON = "conexiones.json"


def _informe_multi_md(datos):
    """Informe en Markdown del análisis de conexiones, para descargar."""
    regiones = ", ".join(datos.get("regions") or [])
    cuentas  = datos.get("accounts") or []
    conns    = datos.get("connections") or []
    fecha    = datetime.now(timezone.utc).strftime("%d/%m/%Y a las %H:%M UTC")

    L = [f"# Conexiones entre cuentas — {datos.get('group_name') or 'AWS'}", ""]
    L += [f"- **Regiones analizadas:** {regiones or '—'}",
          f"- **Objetivos (cuenta + región):** {len(cuentas)}",
          f"- **Conexiones detectadas:** {len(conns)}",
          f"- **Analizado por:** {datos.get('user_email') or '—'}",
          f"- **Fecha:** {fecha}", ""]

    if datos.get("resumen"):
        L += ["## En resumen", "", datos["resumen"], ""]

    L += ["## Objetivos analizados", "",
          "| Cuenta | ID | Región | VPC | TGW | Peering | VPN | DX | Estado |",
          "|---|---|---|---|---|---|---|---|---|"]
    for a in cuentas:
        s = a.get("summary") or {}
        estado = f"⚠️ {a['error']}" if a.get("error") else "OK"
        L.append(
            f"| {a.get('account_name','')} | `{a.get('account_id','')}` | {a.get('region','')} "
            f"| {s.get('vpcs','—')} | {s.get('transit_gateways','—')} | {s.get('vpc_peerings','—')} "
            f"| {s.get('vpn_connections','—')} | {s.get('direct_connect','—')} | {estado} |"
        )
    L.append("")

    L += ["## Conexiones detectadas", ""]
    if not conns:
        L += ["No se detectaron conexiones directas (peering de VPC, Transit Gateway "
              "o peering de TGW) entre los objetivos seleccionados.", ""]
    else:
        L += ["| Tipo | Entre | Detalle | Entre regiones | Misma cuenta |",
              "|---|---|---|---|---|"]
        for c in conns:
            L.append(
                f"| {c.get('type','')} | {c.get('from_name','')} ↔ {c.get('to_name','')} "
                f"| `{c.get('detail','')}` | {'sí' if c.get('cross_region') else 'no'} "
                f"| {'sí' if c.get('same_account') else 'no'} |"
            )
        L.append("")

    if datos.get("narrative"):
        L += ["## Explicación detallada", "", datos["narrative"], ""]

    L += ["---", "",
          "_Generado por AWS Infra Explorer AI (CMC Altostratus). "
          "Documento de análisis interno._"]
    return "\n".join(L)


def _subir_informe_multi(multi_id, datos):
    """Sube el informe a S3 y devuelve {fichero: presigned url}.

    Si falla la subida no se tumba el análisis: el resultado ya está calculado y
    se sigue viendo en pantalla, solo se queda sin descarga.
    """
    enlaces = {}
    ficheros = {
        MULTI_MD:   (_informe_multi_md(datos), "text/markdown; charset=utf-8"),
        MULTI_JSON: (json.dumps({k: v for k, v in datos.items() if k != "downloads"},
                                ensure_ascii=False, indent=2, default=str),
                     "application/json; charset=utf-8"),
    }
    for nombre, (contenido, tipo) in ficheros.items():
        try:
            clave = f"{multi_id}/{nombre}"
            s3_client.put_object(
                Bucket=OUTPUTS_BUCKET, Key=clave,
                Body=contenido.encode("utf-8"), ContentType=tipo,
            )
            enlaces[nombre] = _generate_presigned_url(clave)
        except Exception as e:
            print(f"No se pudo subir {nombre} de {multi_id}: {e}")
    return enlaces


def _multi_resumen(region, collected, connections, generador=None):
    """Respuesta corta y en prosa a «¿cómo se conectan estas cuentas?».

    Va aparte de la narrativa larga porque son dos preguntas distintas: esta se
    lee en quince segundos y es lo primero que aparece en pantalla. El payload
    es mínimo a propósito, solo lo necesario para responderla.
    """
    datos = {
        "emplazamientos": [
            {
                "cuenta": c["account_name"],
                "region": c.get("region") or region,
                "error":  c["error"],
                "vpcs":   len(c["infra"].vpcs) if c["infra"] else 0,
                "tgws":   [t.resource_id for t in c["infra"].transit_gateways] if c["infra"] else [],
                "peerings_vpc": len(c["infra"].vpc_peerings) if c["infra"] else 0,
                # La salida al exterior va con detalle suficiente para describirla
                # sin tener que decir "no puedo afirmar nada": si la VPN cuelga de
                # un TGW se sabe por qué camino entra el tráfico de fuera.
                "vpns": [
                    {"id": v.resource_id, "state": v.state,
                     "colgada_de_tgw": v.transit_gateway_id or None,
                     "cgw": v.customer_gateway_id or None}
                    for v in c["infra"].vpn_connections
                ] if c["infra"] else [],
                "direct_connect": [
                    {"id": d.resource_id, "state": d.state, "ancho_banda": d.bandwidth,
                     "ubicacion": d.location}
                    for d in c["infra"].direct_connect_connections
                ] if c["infra"] else [],
                # Un attachment de DX Gateway en el TGW es la señal de que el
                # Direct Connect entra por ahí, aunque la conexión física viva en
                # otra cuenta y por eso no aparezca en direct_connect.
                "attachments_dxgw_en_tgw": [
                    a.resource_id_ref
                    for t in c["infra"].transit_gateways for a in t.attachments
                    if (a.resource_type or "").lower() == "direct-connect-gateway"
                ] if c["infra"] else [],
            }
            for c in collected
        ],
        "conexiones": [
            {"tipo": x["type"], "de": x["from_name"], "a": x["to_name"],
             "detalle": x["detail"], "entre_regiones": x["cross_region"],
             "misma_cuenta": x["same_account"]}
            for x in connections
        ],
    }
    prompt = (
        "Responde en español, en MÁXIMO 5 frases, a esta pregunta: ¿cómo se conectan entre sí estos "
        "emplazamientos de AWS, y por dónde entra el tráfico de fuera?\n\n"
        "Escribe para un ingeniero de operaciones que quiere entenderlo de un vistazo, antes de leer el "
        "informe completo. Reglas estrictas:\n"
        "- Prosa corrida. Nada de listas, tablas, títulos ni Markdown.\n"
        "- Empieza por el mecanismo que une los emplazamientos entre sí (Transit Gateway, peering de VPC...) "
        "y di quién hace de centro si hay uno.\n"
        "- Cita como mucho UN identificador de recurso, el del elemento central. El resto, por su nombre.\n"
        "- Si NO hay ninguna conexión entre los emplazamientos, dilo en la primera frase sin rodeos.\n"
        "- Dedica UNA frase a la conectividad con el exterior: VPN y Direct Connect. Son enlaces hacia fuera "
        "(on-premise o terceros), NO son conexiones entre estas cuentas, y debes decirlo así de claro. "
        "Di cuántas VPN hay y de qué TGW cuelgan si el campo 'colgada_de_tgw' lo indica. Si "
        "'attachments_dxgw_en_tgw' no está vacío, el Direct Connect entra por ese TGW aunque la lista "
        "'direct_connect' esté vacía, porque la conexión física vive en otra cuenta: dilo tal cual, sin "
        "limitarte a decir que no puedes afirmarlo.\n"
        "- No digas «no puedo afirmar» sobre algo que sí está en el JSON. Reserva esa fórmula para lo que "
        "de verdad falte, y como mucho en media frase.\n"
        "- No repitas cifras que ya se ven en pantalla ni enumeres todas las conexiones una por una.\n\n"
        f"```json\n{json.dumps(datos, ensure_ascii=False, separators=(',', ':'), default=str)}\n```"
    )
    try:
        texto = (generador or _bedrock_generator())._invoke(prompt)
        return (texto or "").strip()
    except Exception as e:
        return f"No se pudo generar el resumen: {e}"


MAX_ATTACHMENTS_POR_TGW = 80


def _resumen_red(c, region):
    """Datos de red de un objetivo para la narrativa.

    Antes solo viajaban los IDs de los TGW y un contador de VPN/DX, así que el
    modelo no podía decir si los TGW estaban enlazados y respondía que el JSON
    no traía attachments. Los extractores sí los recogen: aquí se incluyen.
    """
    base = {
        "target_id":    _target_of(c),
        "account_id":   c["account_id"],
        "account_name": c["account_name"],
        "region":       c.get("region") or region,
        "error":        c["error"],
    }
    infra = c["infra"]
    if not infra:
        return base

    tgws = []
    for t in infra.transit_gateways:
        attachments = t.attachments[:MAX_ATTACHMENTS_POR_TGW]
        tgw = {
            "id":          t.resource_id,
            "asn":         t.amazon_asn,
            "state":       t.state,
            "attachments": [
                {"id": a.resource_id, "tipo": a.resource_type,
                 "apunta_a": a.resource_id_ref, "state": a.state}
                for a in attachments
            ],
            # Una ruta en blackhole es la pista típica de un attachment borrado
            # que dejó la ruta atrás: merece salir en los puntos de atención.
            "rutas_blackhole": sum(
                1 for rt in t.route_tables for r in rt.routes if r.state == "blackhole"
            ),
            "rutas_totales": sum(len(rt.routes) for rt in t.route_tables),
        }
        omitidos = len(t.attachments) - len(attachments)
        if omitidos > 0:
            tgw["attachments_omitidos"] = omitidos
        tgws.append(tgw)

    base.update({
        "vpcs": [
            {"id": v.resource_id, "name": v.name, "cidr": v.cidr_block}
            for v in infra.vpcs
        ],
        "vpc_peerings": [
            {"id": p.resource_id, "vpc_solicitante": p.requester_vpc_id,
             "cidr_solicitante": p.requester_cidr, "vpc_aceptante": p.accepter_vpc_id,
             "cidr_aceptante": p.accepter_cidr, "state": p.state}
            for p in infra.vpc_peerings
        ],
        "transit_gateways": tgws,
        "vpn_connections": [
            {"id": v.resource_id, "state": v.state, "tipo": v.type,
             "tgw": v.transit_gateway_id, "vgw": v.vpn_gateway_id,
             "cgw": v.customer_gateway_id}
            for v in infra.vpn_connections
        ],
        "direct_connect": [
            {"id": d.resource_id, "state": d.state, "ancho_banda": d.bandwidth,
             "ubicacion": d.location}
            for d in infra.direct_connect_connections
        ],
    })
    return base


def _multi_narrative(region, collected, connections, generador=None):
    """Pide a Bedrock una explicación en lenguaje natural de la topología."""
    summary = {
        # Lista, no una sola región: un análisis puede abarcar varias y poner
        # aquí una única región inducía al modelo a redactar como si todo
        # estuviera en el mismo sitio.
        "regions": sorted({c.get("region") or region for c in collected}),
        "accounts": [_resumen_red(c, region) for c in collected],
        "connections": connections,
    }
    prompt = (
        "Eres un arquitecto de redes AWS. A partir de este JSON, explica en español, de forma clara y para un "
        "ingeniero de operaciones, cómo está interconectada la infraestructura. Usa Markdown.\n\n"
        "La unidad de análisis es el par cuenta + región ('target_id'): una misma 'account_id' puede aparecer "
        "VARIAS VECES con regiones distintas, y eso no es un error ni un duplicado. Trátalas como dos "
        "emplazamientos de la misma cuenta y refiérete a cada uno por su nombre y su región.\n\n"
        "Incluye: (1) qué hay a nivel de red en cada cuenta y región, indicando SIEMPRE la región; "
        "(2) cómo se conectan entre sí citando los IDs de los recursos; y (3) puntos de atención para "
        "diagnosticar problemas de conectividad.\n\n"
        "Cada transit gateway trae sus 'attachments' con el campo 'tipo' ('vpc', 'vpn', 'peering', "
        "'direct-connect-gateway'...) y 'apunta_a' con el recurso del otro extremo. Úsalos para decir a qué "
        "está enlazado cada TGW de verdad; un TGW sin attachments está desplegado pero sin uso, y conviene "
        "decirlo. 'rutas_blackhole' mayor que cero indica rutas que apuntan a un attachment que ya no existe: "
        "mencionalo en los puntos de atención. Si aparece 'attachments_omitidos', la lista venía recortada y "
        "debes advertirlo en vez de dar por cerrado el inventario.\n\n"
        "En las conexiones, el campo 'cross_region' indica que une dos regiones distintas y 'same_account' "
        "que ambos extremos son la misma cuenta. Señala de forma explícita las que sean entre regiones y "
        "explica qué implican (latencia añadida, coste del tráfico entre regiones, rutas que hay que revisar "
        "en ambos extremos). Si una conexión es entre regiones Y de la misma cuenta, dilo claramente: suele "
        "ser una arquitectura de respaldo o de recuperación ante desastres.\n\n"
        "Si un objetivo tiene 'error', indícalo y advierte de que su parte del mapa está incompleta. "
        "No inventes recursos ni conexiones que no estén en el JSON.\n\n"
        f"```json\n{json.dumps(summary, indent=2, default=str)}\n```"
    )
    try:
        return (generador or _bedrock_generator())._invoke(prompt)
    except Exception as e:
        return f"No se pudo generar la explicación con IA: {e}"


# ─── Status & Download ───────────────────────────────────────────────────────

def _handle_status(event):
    try:
        analysis_id = event.get("pathParameters", {}).get("analysis_id")
        if not analysis_id:
            return _response(400, {"error": "analysis_id requerido"})
        status = _get_status(analysis_id)
        if not status:
            return _response(404, {"error": "Análisis no encontrado"})
        return _response(200, status)
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_download(event):
    """Devuelve la URL firmada del fichero.

    Con ?mode=json responde 200 con {"url": ...} en vez de un 302. El navegador
    no puede leer la cabecera Location de una redirección pedida con
    redirect:"manual" (la respuesta es opaca), así que el frontend se quedaba sin
    URL y acababa abriendo en una pestaña la propia ruta del API, que sin la
    cabecera Authorization devuelve {"message":"Unauthorized"}.
    """
    try:
        params      = event.get("pathParameters", {})
        analysis_id = params.get("analysis_id")
        filename    = params.get("filename")
        if not analysis_id or not filename:
            return _response(400, {"error": "Parámetros inválidos"})

        clave = f"{analysis_id}/{filename}"
        try:
            s3_client.head_object(Bucket=OUTPUTS_BUCKET, Key=clave)
        except Exception:
            return _response(404, {"error": f"El fichero «{filename}» no existe en este análisis"})

        url = _generate_presigned_url(clave)
        qs  = event.get("queryStringParameters") or {}
        if (qs.get("mode") or "").lower() == "json":
            return _response(200, {"url": url, "filename": filename})
        return _response(302, {}, headers={"Location": url})
    except Exception as e:
        return _response(500, {"error": str(e)})


# ─── History ─────────────────────────────────────────────────────────────────

def _handle_history(event):
    try:
        table    = dynamodb.Table(HISTORY_TABLE)
        response = table.scan()
        items    = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
            items.extend(response.get("Items", []))

        # Agrupar por account_id + region
        groups = {}
        for item in items:
            # Esta tabla guarda también la auditoría de usuarios (analysis_id con
            # prefijo USER_ACTION#), que no tiene cuenta ni región. Su sitio es el
            # registro de actividad de la pantalla de Usuarios, no el historial.
            if str(item.get("analysis_id", "")).startswith("USER_ACTION#"):
                continue

            account_id = item.get("account_id")
            region     = item.get("region")
            if not account_id or not region:
                continue

            key = f"{account_id}_{region}"
            if key not in groups:
                groups[key] = {
                    "account_id":   account_id,
                    "account_name": item.get("account_name", account_id),
                    "group_name":   item.get("group_name", ""),
                    "color":        item.get("color", "#0166ff"),
                    "region":       region,
                    "s3_prefix":    item.get("s3_prefix", key),
                    "analyses":     [],
                }
            groups[key]["analyses"].append({
                "analysis_id": item.get("analysis_id", ""),
                "timestamp":   item.get("timestamp", ""),
                "user_email":  item.get("user_email", ""),
                "status":      item.get("status", ""),
            })

        # Ordenar análisis dentro de cada grupo por timestamp desc
        result = []
        for g in groups.values():
            g["analyses"].sort(key=lambda x: x["timestamp"], reverse=True)
            result.append(g)

        # Ordenar grupos por el timestamp del análisis más reciente
        result.sort(key=lambda x: x["analyses"][0]["timestamp"] if x["analyses"] else "", reverse=True)

        return _response(200, {"groups": result})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _save_history(entry):
    dynamodb.Table(HISTORY_TABLE).put_item(Item=entry)


# ─── Accounts ────────────────────────────────────────────────────────────────

def _handle_accounts_list(event):
    try:
        table    = dynamodb.Table(ACCOUNTS_TABLE)
        response = table.scan()
        items    = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
            items.extend(response.get("Items", []))

        groups = {}
        for item in items:
            gid = item["group_id"]
            if gid not in groups:
                groups[gid] = {
                    "group_id":   gid,
                    "group_name": item.get("group_name", ""),
                    "accounts":   [],
                }
            groups[gid]["accounts"].append({
                "account_id":     item["account_id"],
                "account_name":   item.get("account_name", ""),
                "alias":          item.get("alias", ""),
                "default_region": item.get("default_region", "eu-west-1"),
                "color":          item.get("color", "#0166ff"),
            })

        result = sorted(groups.values(), key=lambda x: x["group_name"])
        return _response(200, {"groups": result})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_accounts_create(event):
    try:
        body           = json.loads(event.get("body", "{}"))
        group_id       = body.get("group_id") or str(uuid.uuid4())[:8]
        group_name     = body.get("group_name", "").strip()
        account_id     = body.get("account_id", "").strip()
        account_name   = body.get("account_name", "").strip()
        alias          = body.get("alias", "").strip()
        default_region = body.get("default_region", "eu-west-1").strip()
        color          = body.get("color", "#0166ff").strip()

        if not group_name or not account_id or not account_name:
            return _response(400, {"error": "group_name, account_id y account_name son requeridos"})
        if not account_id.isdigit() or len(account_id) != 12:
            return _response(400, {"error": "account_id debe ser un número de 12 dígitos"})

        # Una cuenta AWS pertenece a un solo cliente. Sin esta comprobación, el
        # put_item sobreescribía en silencio el registro existente (si era el
        # mismo cliente) o creaba un duplicado en otro cliente.
        existing = _find_account(account_id)
        if existing:
            donde = existing.get("group_name") or "otro cliente"
            return _response(409, {
                "error": f"La cuenta {account_id} ya está registrada en «{donde}» "
                         f"como «{existing.get('account_name', '')}». "
                         f"Si quieres cambiar sus datos, edítala en lugar de volver a crearla."
            })

        dynamodb.Table(ACCOUNTS_TABLE).put_item(Item={
            "group_id":       group_id,
            "group_name":     group_name,
            "account_id":     account_id,
            "account_name":   account_name,
            "alias":          alias,
            "default_region": default_region,
            "color":          color,
            "created_at":     _now_iso(),
        })

        return _response(201, {"group_id": group_id, "account_id": account_id})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_accounts_update(event):
    try:
        params     = event.get("pathParameters", {})
        group_id   = params.get("group_id")
        account_id = params.get("account_id")
        body       = json.loads(event.get("body", "{}"))

        if not group_id or not account_id:
            return _response(400, {"error": "group_id y account_id requeridos"})

        dynamodb.Table(ACCOUNTS_TABLE).update_item(
            Key={"group_id": group_id, "account_id": account_id},
            UpdateExpression="SET group_name=:gn, account_name=:an, alias=:al, default_region=:dr, color=:co",
            ExpressionAttributeValues={
                ":gn": body.get("group_name", ""),
                ":an": body.get("account_name", ""),
                ":al": body.get("alias", ""),
                ":dr": body.get("default_region", "eu-west-1"),
                ":co": body.get("color", "#0166ff"),
            },
        )
        return _response(200, {"updated": True})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_accounts_delete(event):
    try:
        params     = event.get("pathParameters", {})
        group_id   = params.get("group_id")
        account_id = params.get("account_id")

        if not group_id or not account_id:
            return _response(400, {"error": "group_id y account_id requeridos"})

        dynamodb.Table(ACCOUNTS_TABLE).delete_item(
            Key={"group_id": group_id, "account_id": account_id}
        )
        return _response(200, {"deleted": True})
    except Exception as e:
        return _response(500, {"error": str(e)})


# ─── Helpers ─────────────────────────────────────────────────────────────────

def _find_account(account_id):
    """Busca una cuenta registrada en cualquier cliente. None si no existe.

    Pagina el scan: con filtro, DynamoDB puede devolver una primera página vacía
    aunque el elemento exista más adelante.
    """
    try:
        table  = dynamodb.Table(ACCOUNTS_TABLE)
        kwargs = {"FilterExpression": Attr("account_id").eq(account_id)}
        while True:
            response = table.scan(**kwargs)
            for item in response.get("Items", []):
                # Los registros PROFILE comparten tabla pero no son cuentas
                if item.get("account_id") != "PROFILE":
                    return item
            if "LastEvaluatedKey" not in response:
                return None
            kwargs["ExclusiveStartKey"] = response["LastEvaluatedKey"]
    except Exception:
        return None


def _get_account_info(account_id):
    item = _find_account(account_id)
    if item:
        return (
            item.get("account_name", account_id),
            item.get("group_name", ""),
            item.get("color", "#0166ff"),
        )
    return account_id, "", "#0166ff"


def _save_status(s3_prefix, data):
    s3_client.put_object(
        Bucket=OUTPUTS_BUCKET,
        Key=f"{s3_prefix}/status.json",
        Body=json.dumps(data),
        ContentType="application/json",
    )


def _get_status(s3_prefix):
    try:
        response = s3_client.get_object(Bucket=OUTPUTS_BUCKET, Key=f"{s3_prefix}/status.json")
        return json.loads(response["Body"].read())
    except Exception:
        return None


def _get_user_email(event):
    """Email del usuario que realiza la petición (el 'quién' del registro de actividad).

    Orden de resolución:
      1. Claims del authorizer JWT de API Gateway — fuente fiable, requiere que la
         ruta tenga el authorizer Cognito asociado.
      2. Payload del id_token recibido en 'Authorization: Bearer ...'.
      3. Campo 'user_email' del body.
      4. Parámetro 'user_email' del query string.
    """
    try:
        claims = (event.get("requestContext", {})
                       .get("authorizer", {})
                       .get("jwt", {})
                       .get("claims", {})) or {}
        if claims.get("email"):
            return str(claims["email"]).strip().lower()
    except Exception:
        pass

    email = _email_from_bearer(event)
    if email:
        return email

    try:
        body = json.loads(event.get("body") or "{}")
        if isinstance(body, dict) and body.get("user_email"):
            return str(body["user_email"]).strip().lower()
    except Exception:
        pass

    qs = event.get("queryStringParameters") or {}
    if qs.get("user_email"):
        return str(qs["user_email"]).strip().lower()

    return ""


def _email_from_bearer(event):
    """Lee el claim 'email' del JWT que llega en el header Authorization.

    Solo se usa para atribuir acciones en el registro de actividad. La validación
    criptográfica del token corresponde al authorizer JWT de API Gateway; aquí
    únicamente se decodifica el payload.
    """
    try:
        headers = {k.lower(): v for k, v in (event.get("headers") or {}).items()}
        auth    = headers.get("authorization", "")
        if not auth.lower().startswith("bearer "):
            return ""
        parts = auth.split(" ", 1)[1].strip().split(".")
        if len(parts) < 2:
            return ""
        payload_b64 = parts[1] + "=" * (-len(parts[1]) % 4)
        payload     = json.loads(base64.urlsafe_b64decode(payload_b64))
        return str(payload.get("email", "")).strip().lower()
    except Exception:
        return ""


def _now_iso():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _generate_presigned_url(s3_key):
    return s3_client.generate_presigned_url(
        "get_object",
        Params={"Bucket": OUTPUTS_BUCKET, "Key": s3_key},
        ExpiresIn=3600,
    )


def _handle_profile_get(event):
    try:
        group_id = event.get("pathParameters", {}).get("group_id")
        if not group_id:
            return _response(400, {"error": "group_id requerido"})
        item = dynamodb.Table(ACCOUNTS_TABLE).get_item(
            Key={"group_id": group_id, "account_id": "PROFILE"}
        ).get("Item")
        if not item:
            return _response(200, {"profile": {}})
        return _response(200, {"profile": {
            "cmc_level":      item.get("cmc_level", ""),
            "identity":       item.get("identity", ""),
            "cicd":           item.get("cicd", []),
            "containers":     item.get("containers", []),
            "observability":  item.get("observability", []),
            "runbook":        item.get("runbook", ""),
            "notion_page_id": item.get("notion_page_id", ""),
        }})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_profile_put(event):
    try:
        group_id = event.get("pathParameters", {}).get("group_id")
        if not group_id:
            return _response(400, {"error": "group_id requerido"})
        body = json.loads(event.get("body", "{}"))
        dynamodb.Table(ACCOUNTS_TABLE).put_item(Item={
            "group_id":       group_id,
            "account_id":     "PROFILE",
            "cmc_level":      body.get("cmc_level", ""),
            "identity":       body.get("identity", ""),
            "cicd":           body.get("cicd", []),
            "containers":     body.get("containers", []),
            "observability":  body.get("observability", []),
            "runbook":        body.get("runbook", ""),
            "notion_page_id": body.get("notion_page_id", ""),
            "updated_at":     _now_iso(),
        })
        return _response(200, {"saved": True})
    except Exception as e:
        return _response(500, {"error": str(e)})

# ─── Users ───────────────────────────────────────────────────────────────────

def _handle_users_list(event):
    try:
        if not COGNITO_USER_POOL_ID:
            return _response(503, {"error": "COGNITO_USER_POOL_ID no configurado"})
        users = []
        kwargs = {"UserPoolId": COGNITO_USER_POOL_ID, "Limit": 60}
        response = cognito_client.list_users(**kwargs)
        while True:
            for u in response.get("Users", []):
                attrs = {a["Name"]: a["Value"] for a in u.get("Attributes", [])}
                users.append({
                    "email":      attrs.get("email", u["Username"]),
                    "status":     u["UserStatus"],
                    "enabled":    u["Enabled"],
                    "created_at": u["UserCreateDate"].strftime("%Y-%m-%dT%H:%M:%SZ"),
                })
            token = response.get("PaginationToken")
            if not token:
                break
            response = cognito_client.list_users(**kwargs, PaginationToken=token)
        return _response(200, {"users": users})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_users_create(event):
    try:
        if not COGNITO_USER_POOL_ID:
            return _response(503, {"error": "COGNITO_USER_POOL_ID no configurado"})
        body  = json.loads(event.get("body", "{}"))
        email = body.get("email", "").strip().lower()
        if not email or not email.endswith("@altostratus.es"):
            return _response(400, {"error": "El email debe ser @altostratus.es"})
        cognito_client.admin_create_user(
            UserPoolId=COGNITO_USER_POOL_ID,
            Username=email,
            UserAttributes=[{"Name": "email", "Value": email},
                            {"Name": "email_verified", "Value": "true"}],
            DesiredDeliveryMediums=["EMAIL"],
        )
        created_by = _get_user_email(event)
        _save_history({
            "analysis_id": f"USER_ACTION#{uuid.uuid4()}",
            "timestamp":   _now_iso(),
            "action":      "CREATE",
            "target":      email,
            "user_email":  created_by,
        })
        return _response(201, {"created": email})
    except cognito_client.exceptions.UsernameExistsException:
        return _response(409, {"error": "Este usuario ya existe"})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _handle_users_delete(event):
    try:
        if not COGNITO_USER_POOL_ID:
            return _response(503, {"error": "COGNITO_USER_POOL_ID no configurado"})
        email      = event.get("pathParameters", {}).get("email", "").strip()
        deleted_by = _get_user_email(event)
        if not email:
            return _response(400, {"error": "email requerido"})
        if email.lower() == deleted_by.lower() and deleted_by:
            return _response(400, {"error": "No puedes eliminar tu propia cuenta"})
        cognito_client.admin_delete_user(
            UserPoolId=COGNITO_USER_POOL_ID, Username=email,
        )
        _save_history({
            "analysis_id": f"USER_ACTION#{uuid.uuid4()}",
            "timestamp":   _now_iso(),
            "action":      "DELETE",
            "target":      email,
            "user_email":  deleted_by,
        })
        return _response(200, {"deleted": email})
    except cognito_client.exceptions.UserNotFoundException:
        return _response(404, {"error": "Usuario no encontrado"})
    except Exception as e:
        return _response(500, {"error": str(e)})

def _get_cognito_user_status(email):
    """Estado del usuario en Cognito (FORCE_CHANGE_PASSWORD, CONFIRMED, ...).

    Se usa ListUsers con filtro por email en lugar de AdminGetUser para no
    necesitar permisos IAM adicionales.
    """
    try:
        resp = cognito_client.list_users(
            UserPoolId=COGNITO_USER_POOL_ID,
            Filter=f'email = "{email}"',
            Limit=1,
        )
        users = resp.get("Users", [])
        return users[0]["UserStatus"] if users else ""
    except Exception:
        return ""


def _handle_users_reset(event):
    try:
        if not COGNITO_USER_POOL_ID:
            return _response(503, {"error": "COGNITO_USER_POOL_ID no configurado"})
        email    = event.get("pathParameters", {}).get("email", "").strip()
        reset_by = _get_user_email(event)
        if not email:
            return _response(400, {"error": "email requerido"})

        if _get_cognito_user_status(email) == "FORCE_CHANGE_PASSWORD":
            # El usuario nunca ha entrado. Un reset normal le enviaría un simple
            # código de verificación, sin explicar nada. Reenviamos la invitación
            # completa: nueva contraseña temporal + instrucciones para crear la suya.
            cognito_client.admin_create_user(
                UserPoolId=COGNITO_USER_POOL_ID,
                Username=email,
                MessageAction="RESEND",
                DesiredDeliveryMediums=["EMAIL"],
            )
            action = "RESEND_INVITE"
        else:
            cognito_client.admin_reset_user_password(
                UserPoolId=COGNITO_USER_POOL_ID, Username=email,
            )
            action = "RESET_PASSWORD"

        _save_history({
            "analysis_id": f"USER_ACTION#{uuid.uuid4()}",
            "timestamp":   _now_iso(),
            "action":      action,
            "target":      email,
            "user_email":  reset_by,
        })
        return _response(200, {"reset": email, "action": action})
    except cognito_client.exceptions.UserNotFoundException:
        return _response(404, {"error": "Usuario no encontrado"})
    except Exception as e:
        return _response(500, {"error": str(e)})

def _handle_users_log(event):
    try:
        table    = dynamodb.Table(HISTORY_TABLE)
        response = table.scan(
            FilterExpression=Attr("analysis_id").begins_with("USER_ACTION#")
        )
        items = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(
                FilterExpression=Attr("analysis_id").begins_with("USER_ACTION#"),
                ExclusiveStartKey=response["LastEvaluatedKey"],
            )
            items.extend(response.get("Items", []))
        items.sort(key=lambda x: x.get("timestamp", ""), reverse=True)
        return _response(200, {"logs": items[:300]})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _get_notion_token():
    global _notion_token_cache
    if _notion_token_cache:
        return _notion_token_cache
    if NOTION_TOKEN:                       # override por env var si existe
        _notion_token_cache = NOTION_TOKEN
        return _notion_token_cache
    try:
        resp = secrets_client.get_secret_value(SecretId=NOTION_SECRET_NAME)
        _notion_token_cache = resp.get("SecretString", "")
    except Exception as e:
        print(f"No se pudo leer el secreto de Notion: {e}")
        _notion_token_cache = ""
    return _notion_token_cache


def _handle_notion(event):
    try:
        notion_token = _get_notion_token()
        if not notion_token:
            return _response(503, {"error": "Notion no está configurado. Falta el secreto en Secrets Manager."})

        s3_prefix = event.get("pathParameters", {}).get("s3_prefix")
        if not s3_prefix:
            return _response(400, {"error": "s3_prefix requerido"})

        body = json.loads(event.get("body", "{}"))

        # Leer el análisis de S3
        status = _get_status(s3_prefix)
        if not status or status.get("status") != "completed":
            return _response(400, {"error": "El análisis no está completado o no existe"})

        # Los análisis de conexiones van a la página interna del CMC, no a la del
        # cliente: son material de diagnóstico nuestro, no un entregable.
        if status.get("type") == "multi":
            notion_page_id = NOTION_INTERNAL_PAGE_ID or body.get("notion_page_id", "").strip()
            if not notion_page_id:
                return _response(400, {"error":
                    "Falta la página interna de Notion. Configura notion_internal_page_id "
                    "en terraform/envs/cmc.tfvars y vuelve a desplegar."})
            return _notion_conexiones(event, s3_prefix, status, notion_page_id, notion_token)

        notion_page_id = body.get("notion_page_id", "").strip()
        if not notion_page_id:
            return _response(400, {"error": "notion_page_id requerido — configúralo en el Service Profile del cliente"})

        # Generar URL pública temporal del SVG si existe (24h)
        diagram_url = None
        svg_key     = f"{s3_prefix}/diagram_summary.svg"
        try:
            s3_client.head_object(Bucket=OUTPUTS_BUCKET, Key=svg_key)
            diagram_url = s3_client.generate_presigned_url(
                "get_object",
                Params={"Bucket": OUTPUTS_BUCKET, "Key": svg_key},
                ExpiresIn=86400,
            )
        except Exception:
            pass

        from generators.notion_generator import NotionGenerator
        notion   = NotionGenerator(notion_token)
        page_url = notion.create_analysis_page(
            parent_page_id = notion_page_id,
            group_name     = status.get("group_name", ""),
            account_name   = status.get("account_name", s3_prefix),
            account_id     = status.get("account_id", ""),
            region         = status.get("region", ""),
            user_email     = status.get("user_email", "") or _get_user_email(event),
            documentation  = status.get("documentation", ""),
            suggestions    = status.get("suggestions", ""),
            diagram_url    = diagram_url,
        )

        return _response(200, {"url": page_url})

    except Exception as e:
        return _response(500, {"error": str(e)})


def _notion_conexiones(event, s3_prefix, status, notion_page_id, notion_token):
    """Publica un análisis de conexiones en la página interna del CMC."""
    from generators.notion_generator import NotionGenerator
    notion   = NotionGenerator(notion_token)
    page_url = notion.create_connections_page(
        parent_page_id = notion_page_id,
        group_name     = status.get("group_name", ""),
        regions        = status.get("regions") or [status.get("region", "")],
        targets        = status.get("accounts") or [],
        connections    = status.get("connections") or [],
        resumen        = status.get("resumen", ""),
        narrative      = status.get("narrative", ""),
        user_email     = status.get("user_email", "") or _get_user_email(event),
    )
    return _response(200, {"url": page_url})


# ─── Health Score & Alerts ───────────────────────────────────────────────────

def _generate_security_alerts(infra):
    """Genera alertas de seguridad a partir de la infraestructura."""
    alerts = []

    critical_ports = {22, 3389}
    sensitive_ports = {3306, 5432, 1433, 27017, 6379, 9200}
    for sg in infra.security_groups:
        sg_name = sg.name or sg.resource_id
        for rule in sg.ingress_rules:
            for cidr in rule.cidr_blocks:
                if cidr in ("0.0.0.0/0", "::/0"):
                    if rule.from_port == 0 and rule.to_port == 65535:
                        alerts.append({"severity": "critical", "resource": sg_name, "type": "SG", "msg": "Todos los puertos abiertos al mundo"})
                    elif rule.from_port in critical_ports:
                        alerts.append({"severity": "critical", "resource": sg_name, "type": "SG", "msg": f"Puerto {rule.from_port} abierto al mundo (SSH/RDP)"})
                    elif rule.from_port in sensitive_ports:
                        alerts.append({"severity": "high", "resource": sg_name, "type": "SG", "msg": f"Puerto {rule.from_port} (base de datos) abierto al mundo"})
                    elif rule.to_port - rule.from_port > 100:
                        alerts.append({"severity": "medium", "resource": sg_name, "type": "SG", "msg": f"Rango amplio de puertos abierto ({rule.from_port}-{rule.to_port})"})
                    else:
                        alerts.append({"severity": "high", "resource": sg_name, "type": "SG", "msg": f"Puerto {rule.from_port} abierto al mundo"})

    for rds in infra.rds_instances:
        rds_name = rds.name or rds.resource_id
        if rds.publicly_accessible:
            alerts.append({"severity": "critical", "resource": rds_name, "type": "RDS", "msg": "Acceso publico habilitado"})
        if not rds.multi_az:
            alerts.append({"severity": "high", "resource": rds_name, "type": "RDS", "msg": "Sin Multi-AZ (sin alta disponibilidad)"})

    for vpc in infra.vpcs:
        vpc_name = vpc.name or vpc.resource_id
        vpc_nats = [n for n in infra.nat_gateways if n.vpc_id == vpc.resource_id]
        if 0 < len(vpc_nats) < 2:
            alerts.append({"severity": "medium", "resource": vpc_name, "type": "VPC", "msg": "Un solo NAT Gateway (sin redundancia AZ)"})

    for eip in infra.elastic_ips:
        if not eip.association_id:
            alerts.append({"severity": "low", "resource": eip.public_ip, "type": "EIP", "msg": "EIP sin asociar (coste innecesario)"})

    for ec2 in infra.instances:
        ec2_name = ec2.name or ec2.resource_id
        if ec2.state == "stopped":
            alerts.append({"severity": "medium", "resource": ec2_name, "type": "EC2", "msg": "Instancia detenida"})

    if infra.iam_summary:
        for user in getattr(infra.iam_summary, "users", []):
            if not user.mfa_active:
                alerts.append({"severity": "high", "resource": user.username, "type": "IAM", "msg": "Usuario sin MFA habilitado"})

    no_name_count = sum(1 for ec2 in infra.instances if not ec2.name)
    if no_name_count > 0:
        alerts.append({"severity": "info", "resource": f"{no_name_count} instancias", "type": "EC2", "msg": "Instancias sin tag Name"})

    return alerts


# ─── Fase 17 — Diff entre análisis ───────────────────────────────────────────

def _get_previous_infra(s3_prefix, region):
    """Lee el infra_{region}.json existente en S3 (el del análisis anterior)."""
    try:
        resp = s3_client.get_object(Bucket=OUTPUTS_BUCKET, Key=f"{s3_prefix}/infra_{region}.json")
        return json.loads(resp["Body"].read())
    except Exception:
        return None


_DIFF_CATEGORIES = {
    "vpcs": "VPC", "internet_gateways": "Internet Gateway", "nat_gateways": "NAT Gateway",
    "security_groups": "Security Group", "instances": "EC2", "rds_instances": "RDS",
    "route_tables": "Route Table", "load_balancers": "Load Balancer", "target_groups": "Target Group",
    "transit_gateways": "Transit Gateway", "vpn_gateways": "VPN Gateway",
    "customer_gateways": "Customer Gateway", "vpn_connections": "VPN Connection",
    "elastic_ips": "Elastic IP", "vpc_peerings": "VPC Peering",
    "direct_connect_connections": "Direct Connect", "ecs_clusters": "ECS Cluster",
    "efs_file_systems": "EFS", "eks_clusters": "EKS Cluster", "dynamodb_tables": "DynamoDB Table",
}


def _diff_fields(before, after):
    """Compara campos escalares de dos recursos y devuelve los que cambiaron."""
    changes = []
    for field, new_val in after.items():
        if isinstance(new_val, (list, dict)):
            continue  # ignoramos estructuras anidadas para evitar ruido
        old_val = before.get(field)
        if old_val != new_val:
            changes.append({"field": field, "before": old_val, "after": new_val})
    return changes


def _compute_infra_diff(previous, infra):
    """Compara el inventario anterior (dict de S3) con el actual (dataclass)."""
    from dataclasses import asdict
    iam_backup = infra.iam_summary
    infra.iam_summary = None
    current = asdict(infra)
    infra.iam_summary = iam_backup

    diff = {"is_first": previous is None, "added": [], "removed": [], "modified": []}

    for key, label in _DIFF_CATEGORIES.items():
        prev_list = previous.get(key) if previous else []
        if not isinstance(prev_list, list):
            prev_list = []   # en el JSON los vacíos se guardan como texto ("No se encontraron...")
        curr_list = current.get(key) or []
        if not isinstance(curr_list, list):
            curr_list = []

        prev_by_id = {r.get("resource_id"): r for r in prev_list if isinstance(r, dict)}
        curr_by_id = {r.get("resource_id"): r for r in curr_list if isinstance(r, dict)}

        for rid, r in curr_by_id.items():
            if rid not in prev_by_id:
                diff["added"].append({"category": label, "resource_id": rid, "name": r.get("name") or rid})
            else:
                field_changes = _diff_fields(prev_by_id[rid], r)
                if field_changes:
                    diff["modified"].append({"category": label, "resource_id": rid,
                                             "name": r.get("name") or rid, "changes": field_changes})

        for rid, r in prev_by_id.items():
            if rid not in curr_by_id:
                diff["removed"].append({"category": label, "resource_id": rid, "name": r.get("name") or rid})

    diff["has_changes"] = bool(diff["added"] or diff["removed"] or diff["modified"])
    return diff


def _calculate_health_score(infra):
    """Score determinista 0-100. Cada TIPO de problema penaliza una sola vez,
    sin importar cuántos recursos lo presenten (8 usuarios sin MFA = un único
    problema, no ocho). Las severidades menores (low/info) no pueden restar más
    de 10 puntos en conjunto, para que el ruido no hunda el score."""
    alerts = _generate_security_alerts(infra)
    penalties = {"critical": 15, "high": 10, "medium": 5, "low": 3, "info": 2}

    seen = set()
    score = 100
    minor_total = 0
    for alert in alerts:
        # Se normalizan los números del mensaje para que "puerto 443 abierto" y
        # "puerto 8080 abierto" cuenten como UN tipo de problema y no como dos.
        # Sin esto, una cuenta con diez puertos abiertos agotaba los 100 puntos
        # solo con eso y el score daba 0 sin poder distinguir unas cuentas de otras.
        key = (alert["type"], re.sub(r"-?\d+", "N", alert["msg"]))
        if key in seen:
            continue
        seen.add(key)
        severity = alert["severity"]
        pts = penalties.get(severity, 0)
        if severity in ("low", "info"):
            minor_total = min(10, minor_total + pts)
        else:
            score -= pts
    score -= minor_total

    return {"score": max(0, score), "alerts": alerts}


def _build_diagram_summary(infra):
    """Resumen compacto de red para dibujar el diagrama en el navegador."""
    vpcs = []
    for vpc in infra.vpcs:
        vid = vpc.resource_id
        vpcs.append({
            "id":      vid,
            "name":    vpc.name or vid,
            "cidr":    vpc.cidr_block,
            "subnets": len(vpc.subnets),
            "ec2":     sum(1 for i in infra.instances     if i.vpc_id == vid),
            "rds":     sum(1 for r in infra.rds_instances  if r.vpc_id == vid),
            "elb":     sum(1 for l in infra.load_balancers if l.vpc_id == vid),
            "nat":     sum(1 for n in infra.nat_gateways   if n.vpc_id == vid),
        })
    peerings  = [{"a": p.requester_vpc_id, "b": p.accepter_vpc_id} for p in infra.vpc_peerings]
    tgw_links = []
    for t in infra.transit_gateways:
        for att in t.attachments:
            if att.resource_id_ref:
                tgw_links.append({"tgw": t.resource_id, "vpc": att.resource_id_ref})
    return {
        "region":    infra.region,
        "vpcs":      vpcs,
        "peerings":  peerings,
        "tgws":      [t.resource_id for t in infra.transit_gateways],
        "tgw_links": tgw_links,
        "igw":       len(infra.internet_gateways) > 0,
        "vpn":       len(infra.vpn_connections) > 0,
        "dx":        len(infra.direct_connect_connections) > 0,
    }


def _handle_alerts(event):

    """Devuelve todas las alertas activas de todas las cuentas."""
    try:
        table = dynamodb.Table(ACCOUNTS_TABLE)
        response = table.scan()
        items = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
            items.extend(response.get("Items", []))

        all_alerts = []
        for item in items:
            if item["account_id"] == "PROFILE":
                continue
            s3_prefix = f"{item['account_id']}_{item.get('default_region', 'eu-west-1')}"
            status = _get_status(s3_prefix)
            if status and status.get("status") == "completed":
                for alert in status.get("health_score", {}).get("alerts", []):
                    all_alerts.append({
                        **alert,
                        "account_id": item["account_id"],
                        "account_name": item.get("account_name", ""),
                        "group_name": item.get("group_name", ""),
                        "color": item.get("color", "#0166ff"),
                        "region": item.get("default_region", "eu-west-1"),
                    })

        severity_order = {"critical": 0, "high": 1, "medium": 2, "low": 3, "info": 4}
        all_alerts.sort(key=lambda x: severity_order.get(x.get("severity"), 5))
        return _response(200, {"alerts": all_alerts})
    except Exception as e:
        return _response(500, {"error": str(e)})


def _latest_analysis_by_account():
    """Devuelve {account_id: {s3_prefix, region, timestamp}} con el análisis más reciente de cada cuenta (desde history)."""
    result = {}
    try:
        table = dynamodb.Table(HISTORY_TABLE)
        response = table.scan()
        items = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
            items.extend(response.get("Items", []))
        for it in items:
            aid = it.get("account_id")
            if not aid or str(it.get("analysis_id", "")).startswith("USER_ACTION#"):
                continue
            ts = it.get("timestamp", "")
            if aid not in result or ts > result[aid]["timestamp"]:
                result[aid] = {
                    "s3_prefix": it.get("s3_prefix", f"{aid}_{it.get('region', 'eu-west-1')}"),
                    "region":    it.get("region", "eu-west-1"),
                    "timestamp": ts,
                }
    except Exception:
        pass
    return result

def _handle_dashboard(event):
    try:
        # Leer todas las cuentas
        table = dynamodb.Table(ACCOUNTS_TABLE)
        response = table.scan()
        items = response.get("Items", [])
        while "LastEvaluatedKey" in response:
            response = table.scan(ExclusiveStartKey=response["LastEvaluatedKey"])
            items.extend(response.get("Items", []))

        # Último análisis real de cada cuenta (prefijo y región exactos usados)
        latest_by_account = _latest_analysis_by_account()

        groups = {}
        for item in items:
            if item["account_id"] == "PROFILE":
                continue
            gid = item["group_id"]
            if gid not in groups:
                groups[gid] = {"group_id": gid, "group_name": item.get("group_name", ""), "accounts": []}
            groups[gid]["accounts"].append({
                "account_id": item["account_id"],
                "account_name": item.get("account_name", ""),
                "color": item.get("color", "#0166ff"),
                "default_region": item.get("default_region", "eu-west-1"),
            })

        # Para cada cuenta, leer su último status.json
        clients = []
        total_alerts = 0
        scores = []
        for g in groups.values():
            for acc in g["accounts"]:
                latest    = latest_by_account.get(acc["account_id"])
                s3_prefix = latest["s3_prefix"] if latest else f"{acc['account_id']}_{acc['default_region']}"
                region    = latest["region"]    if latest else acc["default_region"]
                status = _get_status(s3_prefix)
                entry = {
                    "group_name": g["group_name"],
                    "account_name": acc["account_name"],
                    "account_id": acc["account_id"],
                    "color": acc["color"],
                    "region": region,
                }
                if status and status.get("status") == "completed":
                    entry["score"] = status.get("health_score", {}).get("score")
                    entry["alerts"] = len(status.get("health_score", {}).get("alerts", []))
                    entry["last_analysis"] = status.get("timestamp", "")
                    if entry["score"] is not None:
                        scores.append(entry["score"])
                        total_alerts += entry["alerts"]
                else:
                    entry["score"] = None
                    entry["alerts"] = 0
                    entry["last_analysis"] = None
                clients.append(entry)

        avg_score = round(sum(scores) / len(scores)) if scores else None
        return _response(200, {
            "total_clients": len(groups),
            "total_accounts": sum(len(g["accounts"]) for g in groups.values()),
            "total_alerts": total_alerts,
            "avg_score": avg_score,
            "clients": clients,
        })
    except Exception as e:
        return _response(500, {"error": str(e)})

def _response(status_code, body, headers=None):
    return {
        "statusCode": status_code,
        "headers":    {"Content-Type": "application/json", **(headers or {})},
        "body":       json.dumps(body),
    }
