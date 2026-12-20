#!/usr/bin/env python3
"""
Asocia a cada cliente del Infra Explorer su página de Notion.

En lugar de copiar a mano el enlace de cada cliente, pregunta a la API de Notion
qué subpáginas cuelgan de la página contenedora y las empareja con los clientes
registrados en el explorer.

    1) Generar el borrador (solo lee, no escribe nada):
       ./venv/bin/python scripts/import_notion_pages.py --parent <URL-o-ID>

    2) Revisar scripts/notion_pages_draft.csv y completar lo que no haya emparejado

    3) Cargar:
       ./venv/bin/python scripts/import_notion_pages.py --load

Hay que ejecutarlo con credenciales de la cuenta de salto: el token de Notion se
lee del mismo secreto de Secrets Manager que usa la Lambda.
"""

import argparse
import csv
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.request

DRAFT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "notion_pages_draft.csv")

SALTO_ACCOUNT_ID = "775200083508"
SECRET_NAME = "infra-explorer/notion-token"
ACCOUNTS_TABLE = "infra-explorer-accounts"
NOTION_API = "https://api.notion.com/v1"


def _boto3():
    try:
        import boto3
        return boto3
    except ModuleNotFoundError:
        sys.exit(
            "Falta boto3 en este intérprete. Usa el del proyecto:\n"
            "  ./venv/bin/python scripts/import_notion_pages.py ..."
        )


def _comprobar_cuenta(boto3):
    ident = boto3.client("sts").get_caller_identity()
    if ident["Account"] != SALTO_ACCOUNT_ID:
        sys.exit(f"Credenciales de la cuenta {ident['Account']}. "
                 f"Esto va en la cuenta de salto ({SALTO_ACCOUNT_ID}).")


def _token(boto3):
    try:
        resp = boto3.client("secretsmanager").get_secret_value(SecretId=SECRET_NAME)
    except Exception as e:
        sys.exit(f"No se pudo leer el secreto {SECRET_NAME}: {e}")
    token = (resp.get("SecretString") or "").strip()
    if not token:
        sys.exit(f"El secreto {SECRET_NAME} está vacío.")
    return token


def _normalizar_id(valor):
    """Acepta una URL de Notion o un ID, con o sin guiones. Devuelve 32 hex."""
    valor = valor.strip()
    hexes = re.findall(r"[0-9a-fA-F]{32}", valor.replace("-", ""))
    if hexes:
        return hexes[-1].lower()
    sys.exit(f"No se encontró un ID de página de Notion en: {valor}")


def _clave(texto):
    """Normaliza un nombre para comparar: sin acentos, sin símbolos, minúsculas."""
    t = unicodedata.normalize("NFKD", texto or "")
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]", "", t.lower())


# Longitud mínima para aceptar una coincidencia por prefijo. Con menos, nombres
# cortos como "NH" o "AMA" emparejarían con cualquier cosa que empiece igual.
MIN_PREFIJO = 4


def emparejar(group_name, por_clave):
    """Busca la página de Notion que corresponde a un cliente.

    Solo acepta coincidencia exacta o por PREFIJO. Nunca por subcadena suelta:
    "Ekon (Cegid)" normaliza a "ekoncegid", que contiene "once" en medio, y eso
    emparejaba Ekon con la página de ONCE.
    """
    clave = _clave(group_name)
    if not clave:
        return None

    exacta = por_clave.get(clave)
    if exacta:
        return exacta

    candidatos = [
        (k, v) for k, v in por_clave.items()
        if len(k) >= MIN_PREFIJO and len(clave) >= MIN_PREFIJO
        and (k.startswith(clave) or clave.startswith(k))
    ]
    if len(candidatos) == 1:
        return candidatos[0][1]
    # Si hay varios, es ambiguo: mejor dejarlo en blanco que acertar por azar
    return None


# ─── Notion ──────────────────────────────────────────────────────────────────

def _notion(token, path):
    req = urllib.request.Request(
        f"{NOTION_API}{path}",
        headers={
            "Authorization": f"Bearer {token}",
            "Notion-Version": "2022-06-28",
            "Content-Type": "application/json",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        detalle = e.read().decode()
        if e.code == 404:
            sys.exit(
                "Notion devuelve 404. El token es válido pero la integración no tiene "
                "acceso a esa página.\n"
                "Abre la página en Notion -> menú ••• -> Conexiones -> añade tu integración.\n"
                f"Detalle: {detalle}"
            )
        if e.code == 401:
            sys.exit(f"Notion devuelve 401: el token no es válido.\nDetalle: {detalle}")
        sys.exit(f"Notion API {e.code}: {detalle}")


def subpaginas(token, parent_id):
    """Devuelve [(titulo, page_id)] de las subpáginas directas de parent_id."""
    paginas, cursor = [], None
    while True:
        path = f"/blocks/{parent_id}/children?page_size=100"
        if cursor:
            path += f"&start_cursor={cursor}"
        data = _notion(token, path)
        for b in data.get("results", []):
            if b.get("type") == "child_page":
                titulo = (b.get("child_page") or {}).get("title", "").strip()
                if titulo:
                    paginas.append((titulo, b["id"].replace("-", "")))
        if not data.get("has_more"):
            return paginas
        cursor = data.get("next_cursor")


# ─── Clientes del explorer ───────────────────────────────────────────────────

def clientes(boto3):
    """Devuelve {group_name: group_id} y {group_id: notion_page_id actual}."""
    tabla = boto3.resource("dynamodb").Table(ACCOUNTS_TABLE)
    items, resp = [], tabla.scan()
    items.extend(resp.get("Items", []))
    while "LastEvaluatedKey" in resp:
        resp = tabla.scan(ExclusiveStartKey=resp["LastEvaluatedKey"])
        items.extend(resp.get("Items", []))

    grupos, actuales = {}, {}
    for i in items:
        if i.get("group_name"):
            grupos[i["group_name"]] = i["group_id"]
        if i.get("account_id") == "PROFILE" and i.get("notion_page_id"):
            actuales[i["group_id"]] = i["notion_page_id"]
    return grupos, actuales


# ─── Paso 1: borrador ────────────────────────────────────────────────────────

def generar(parent):
    boto3 = _boto3()
    _comprobar_cuenta(boto3)
    token = _token(boto3)
    parent_id = _normalizar_id(parent)

    paginas = subpaginas(token, parent_id)
    if not paginas:
        sys.exit("Esa página no tiene subpáginas. ¿Es la página contenedora correcta?")

    grupos, actuales = clientes(boto3)
    por_clave = {_clave(t): (t, pid) for t, pid in paginas}

    filas, sin_emparejar = [], []
    for group_name, group_id in sorted(grupos.items()):
        match = emparejar(group_name, por_clave)
        if match:
            filas.append({
                "group_name": group_name,
                "group_id": group_id,
                "notion_page_title": match[0],
                "notion_page_id": match[1],
                "ya_configurado": "si" if actuales.get(group_id) else "",
            })
        else:
            sin_emparejar.append(group_name)
            filas.append({
                "group_name": group_name,
                "group_id": group_id,
                "notion_page_title": "",
                "notion_page_id": "",
                "ya_configurado": "si" if actuales.get(group_id) else "",
            })

    with open(DRAFT_PATH, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=[
            "group_name", "group_id", "notion_page_title",
            "notion_page_id", "ya_configurado",
        ])
        w.writeheader()
        w.writerows(filas)

    emparejados = sum(1 for r in filas if r["notion_page_id"])
    print(f"Subpáginas encontradas en Notion: {len(paginas)}")
    print(f"Clientes en el explorer: {len(grupos)}")
    print(f"Emparejados automáticamente: {emparejados}\n")

    for r in filas:
        marca = "OK " if r["notion_page_id"] else "-- "
        print(f"  {marca} {r['group_name']:<20} {r['notion_page_title']}")

    if sin_emparejar:
        print(f"\nSin emparejar ({len(sin_emparejar)}): {', '.join(sin_emparejar)}")
        print("Complétalos a mano en el CSV o déjalos en blanco para omitirlos.")

    titulos_sueltos = set(t for t, _ in paginas) - {r["notion_page_title"] for r in filas}
    if titulos_sueltos:
        print(f"\nPáginas de Notion sin cliente asociado: {', '.join(sorted(titulos_sueltos))}")

    print(f"\nBorrador: {DRAFT_PATH}")
    print("Revisa y luego:  ./venv/bin/python scripts/import_notion_pages.py --load")


# ─── Paso 2: cargar ──────────────────────────────────────────────────────────

def cargar(dry_run):
    boto3 = _boto3()
    _comprobar_cuenta(boto3)

    if not os.path.exists(DRAFT_PATH):
        sys.exit(f"No existe {DRAFT_PATH}. Ejecuta primero con --parent.")

    with open(DRAFT_PATH, encoding="utf-8") as f:
        filas = list(csv.DictReader(f))

    pendientes = [r for r in filas if r.get("notion_page_id", "").strip()]
    if not pendientes:
        sys.exit("Ninguna fila tiene notion_page_id. Nada que cargar.")

    tabla = boto3.resource("dynamodb").Table(ACCOUNTS_TABLE)

    print(f"A configurar: {len(pendientes)} clientes\n")
    for r in pendientes:
        page_id = _normalizar_id(r["notion_page_id"])
        print(f"  {r['group_name']:<20} -> {page_id}")
        if dry_run:
            continue
        # update_item y no put_item: el Service Profile tiene más campos
        # (nivel CMC, runbook, observabilidad...) y hay que conservarlos.
        tabla.update_item(
            Key={"group_id": r["group_id"], "account_id": "PROFILE"},
            UpdateExpression="SET notion_page_id = :p, updated_at = :u",
            ExpressionAttributeValues={":p": page_id, ":u": _ahora()},
        )

    print("\n--dry-run: no se ha escrito nada." if dry_run
          else f"\nListo: {len(pendientes)} clientes configurados.")


def _ahora():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--parent", help="URL o ID de la página contenedora de Notion")
    p.add_argument("--load", action="store_true", help="cargar el CSV en los Service Profiles")
    p.add_argument("--dry-run", action="store_true", help="con --load, no escribe nada")
    args = p.parse_args()

    if args.load:
        cargar(args.dry_run)
    elif args.parent:
        generar(args.parent)
    else:
        p.print_help()
