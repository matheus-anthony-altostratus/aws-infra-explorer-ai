#!/usr/bin/env python3
"""
Importa los clientes y sus cuentas AWS al Infra Explorer, leyéndolos de ~/.aws/config.

Se usa en dos pasos, a propósito: el nombre del cliente se infiere del nombre del
perfil y conviene revisarlo antes de escribir nada en la base de datos.

    1) Generar el borrador para revisar:
       python3 scripts/import_accounts.py

    2) Revisar y corregir a mano scripts/accounts_draft.csv

    3) Cargar (requiere credenciales de la cuenta de salto):
       python3 scripts/import_accounts.py --load

La carga es idempotente: las cuentas que ya existen se omiten y los clientes que
ya están registrados conservan su group_id, así que se puede repetir sin estropear
nada de lo que ya hay dado de alta.
"""

import argparse
import configparser
import csv
import os
import re
import sys
import uuid
from collections import defaultdict

CONFIG_PATH = os.path.expanduser("~/.aws/config")
DRAFT_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "accounts_draft.csv")

SALTO_ACCOUNT_ID = "775200083508"

# Solo las cuentas que gestionamos nosotros. El resto de roles del fichero
# (reselling, acens, autogestionados...) son de otros equipos.
ROLES_CARTERA = {"cmc_role_admin", "cct_role_admin"}

# Nombre bonito del cliente a partir del prefijo del perfil. Lo que no esté aquí
# se deduce del prefijo y se capitaliza, y se revisa en el CSV.
NOMBRES = {
    "once": "ONCE",
    "tirea": "TIREA",
    "ekon": "Ekon (Cegid)",
    "xelio": "XElio",
    "realmadrid": "Real Madrid",
    "osakidetza": "Osakidetza",
    "caf": "CAF",
    "semark": "SEMARK",
    "aspy": "Aspy",
    "rfec": "RFEC",
    "naturandina": "Naturandina",
    "centenario": "Centenario",
    "nh": "NH",
    "as": "Altostratus",
    "tcct": "TCCT",
    "ama": "AMA",
    "red": "Red.es",
    "dss": "DSS",
    "gis": "GIS",
    "ulma": "ULMA",
    "matrix": "Matrix",
    "melia": "Meliá",
    "resnova": "Resnova",
    "wurth": "Würth",
    "ingeteam": "Ingeteam",
    "ceconsulting": "CE Consulting",
}

PALETA = [
    "#0166ff", "#f20e70", "#10b981", "#f59e0b", "#8b5cf6", "#06b6d4",
    "#ef4444", "#f97316", "#84cc16", "#14b8a6", "#e879f9", "#fb7185",
    "#fbbf24", "#a3e635", "#38bdf8", "#c084fc",
]


# ─── Paso 1: leer ~/.aws/config y proponer la agrupación ─────────────────────

def leer_perfiles():
    cfg = configparser.RawConfigParser()
    if not cfg.read(CONFIG_PATH):
        sys.exit(f"No se pudo leer {CONFIG_PATH}")

    perfiles_salto = {
        sec.replace("profile ", "")
        for sec in cfg.sections()
        if dict(cfg[sec]).get("sso_account_id") == SALTO_ACCOUNT_ID
    }

    cuentas = {}
    for sec in cfg.sections():
        d = dict(cfg[sec])
        nombre = sec.replace("profile ", "")
        m = re.match(r"arn:aws:iam::(\d{12}):role/(.+)", d.get("role_arn", ""))
        if not m:
            continue
        account_id, rol = m.groups()
        if rol not in ROLES_CARTERA:
            continue
        if d.get("source_profile") not in perfiles_salto:
            continue
        # Si dos perfiles apuntan a la misma cuenta, nos quedamos con el primero
        cuentas.setdefault(account_id, {
            "perfil": nombre,
            "region": d.get("region", "eu-west-1"),
        })
    return cuentas


def cliente_de(perfil):
    """Prefijo del perfil hasta el primer guion. 'once-servicios-zgz' -> 'once'."""
    prefijo = perfil.split("-")[0].lower()
    # naturandina-2, naturandina-3 -> naturandina
    prefijo = re.sub(r"\d+$", "", prefijo)
    return NOMBRES.get(prefijo, prefijo.capitalize())


def generar_borrador():
    cuentas = leer_perfiles()
    if not cuentas:
        sys.exit("No se encontró ninguna cuenta de la cartera en ~/.aws/config")

    por_cliente = defaultdict(list)
    for account_id, info in cuentas.items():
        por_cliente[cliente_de(info["perfil"])].append((account_id, info))

    colores = {c: PALETA[i % len(PALETA)] for i, c in enumerate(sorted(por_cliente))}

    filas = []
    for cliente in sorted(por_cliente):
        for account_id, info in sorted(por_cliente[cliente], key=lambda x: x[1]["perfil"]):
            filas.append({
                "group_name": cliente,
                "account_id": account_id,
                "account_name": info["perfil"],
                "alias": "",
                "default_region": info["region"],
                "color": colores[cliente],
            })

    with open(DRAFT_PATH, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=[
            "group_name", "account_id", "account_name",
            "alias", "default_region", "color",
        ])
        w.writeheader()
        w.writerows(filas)

    print(f"Borrador generado: {DRAFT_PATH}")
    print(f"  {len(filas)} cuentas en {len(por_cliente)} clientes\n")
    for cliente in sorted(por_cliente):
        print(f"  {len(por_cliente[cliente]):>3}  {cliente}")
    print("\nRevisa el CSV (sobre todo la columna group_name) y luego:")
    print("  python3 scripts/import_accounts.py --load")


# ─── Paso 2: cargar en DynamoDB ──────────────────────────────────────────────

def cargar(tabla_nombre, dry_run):
    try:
        import boto3
    except ModuleNotFoundError:
        sys.exit(
            "Falta boto3 en este intérprete. Usa el del proyecto:\n"
            "  ./venv/bin/python scripts/import_accounts.py --load"
        )

    if not os.path.exists(DRAFT_PATH):
        sys.exit(f"No existe {DRAFT_PATH}. Ejecuta primero el script sin --load.")

    with open(DRAFT_PATH, encoding="utf-8") as f:
        filas = [r for r in csv.DictReader(f) if r.get("account_id", "").strip()]

    sts = boto3.client("sts")
    ident = sts.get_caller_identity()
    if ident["Account"] != SALTO_ACCOUNT_ID:
        sys.exit(f"Credenciales de la cuenta {ident['Account']}. "
                 f"Esto hay que ejecutarlo en la cuenta de salto ({SALTO_ACCOUNT_ID}).")

    tabla = boto3.resource("dynamodb").Table(tabla_nombre)

    # Estado actual: para no duplicar cuentas ni crear clientes repetidos
    existentes = []
    resp = tabla.scan()
    existentes.extend(resp.get("Items", []))
    while "LastEvaluatedKey" in resp:
        resp = tabla.scan(ExclusiveStartKey=resp["LastEvaluatedKey"])
        existentes.extend(resp.get("Items", []))

    cuentas_ya = {i["account_id"] for i in existentes if i.get("account_id") != "PROFILE"}
    grupos_ya = {
        i.get("group_name"): i["group_id"]
        for i in existentes if i.get("group_name")
    }

    print(f"Tabla {tabla_nombre}: {len(cuentas_ya)} cuentas y "
          f"{len(grupos_ya)} clientes ya registrados\n")

    group_ids = dict(grupos_ya)
    nuevas, omitidas = [], []

    for fila in filas:
        account_id = fila["account_id"].strip()
        group_name = fila["group_name"].strip()

        if not re.fullmatch(r"\d{12}", account_id):
            omitidas.append((account_id, "account_id no es de 12 dígitos"))
            continue
        if account_id in cuentas_ya:
            omitidas.append((account_id, f"ya registrada ({group_name})"))
            continue
        if not group_name:
            omitidas.append((account_id, "sin group_name"))
            continue

        if group_name not in group_ids:
            group_ids[group_name] = str(uuid.uuid4())[:8]

        nuevas.append({
            "group_id": group_ids[group_name],
            "group_name": group_name,
            "account_id": account_id,
            "account_name": fila.get("account_name", "").strip() or account_id,
            "alias": fila.get("alias", "").strip(),
            "default_region": fila.get("default_region", "").strip() or "eu-west-1",
            "color": fila.get("color", "").strip() or "#0166ff",
            "created_at": _ahora(),
        })
        cuentas_ya.add(account_id)

    for account_id, motivo in omitidas:
        print(f"  omitida {account_id}: {motivo}")
    if omitidas:
        print()

    clientes_nuevos = sorted({n["group_name"] for n in nuevas} - set(grupos_ya))
    print(f"A crear: {len(nuevas)} cuentas")
    if clientes_nuevos:
        print(f"Clientes nuevos: {', '.join(clientes_nuevos)}")

    if dry_run:
        print("\n--dry-run: no se ha escrito nada.")
        return

    if not nuevas:
        print("\nNada que hacer.")
        return

    with tabla.batch_writer() as batch:
        for item in nuevas:
            batch.put_item(Item=item)

    print(f"\nListo: {len(nuevas)} cuentas creadas.")


def _ahora():
    from datetime import datetime, timezone
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# ─── Main ────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("--load", action="store_true",
                   help="cargar el CSV en DynamoDB (si no, solo genera el borrador)")
    p.add_argument("--dry-run", action="store_true",
                   help="con --load, enseña qué haría sin escribir nada")
    p.add_argument("--table", default="infra-explorer-accounts",
                   help="nombre de la tabla DynamoDB")
    args = p.parse_args()

    if args.load:
        cargar(args.table, args.dry_run)
    else:
        generar_borrador()
