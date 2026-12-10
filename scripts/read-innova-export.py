"""Lee la exportación oficial de Consumos de Innova, sin ejecutar fórmulas."""
import json
import re
import sys
import unicodedata
from decimal import Decimal
from pathlib import Path
from zipfile import ZipFile
from xml.etree import ElementTree as ET

NS = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
HEADERS = ['numero de linea', 'apodo / nombre', 'activa', 'limite estatico mensual (gb)', 'limite dinamico mensual (gb)', 'adicionales este mes (gb)', 'pausada', 'consumo mes actual (gb)']

def normalize(value):
    return ''.join(c for c in unicodedata.normalize('NFD', value.strip().lower()) if unicodedata.category(c) != 'Mn')

def quantity(value, unlimited=False):
    value = value.strip()
    if not value:
        return None, False
    if unlimited and normalize(value) == 'sin limite':
        return None, True
    # El exportador usa punto decimal y coma de miles (distinto de la interfaz).
    if not re.fullmatch(r'(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,3})?\s*GB', value):
        raise ValueError('Formato de cantidad desconocido en la exportación.')
    amount = Decimal(value.replace('GB', '').replace(',', '').strip())
    if amount > 10000000:
        raise ValueError('Cantidad fuera de rango.')
    return float(amount), False

def boolean(value):
    value = normalize(value)
    if value in ['si', 'true']:
        return True
    if value in ['no', 'false']:
        return False
    raise ValueError('Estado desconocido en la exportación.')

def read_export(filename):
    if Path(filename).stat().st_size > 5 * 1024 * 1024:
        raise ValueError('La exportación supera el tamaño permitido.')
    with ZipFile(filename) as archive:
        entries = archive.infolist()
        if len(entries) > 1000 or sum(i.file_size for i in entries) > 40 * 1024 * 1024:
            raise ValueError('El libro supera los límites permitidos.')
        strings = [''.join(si.itertext()) for si in ET.fromstring(archive.read('xl/sharedStrings.xml')).findall('m:si', NS)]
        sheet = ET.fromstring(archive.read('xl/worksheets/sheet1.xml'))
        rows = []
        for row in sheet.findall('.//m:sheetData/m:row', NS):
            cells = {}
            for cell in row.findall('m:c', NS):
                if cell.find('m:f', NS) is not None:
                    raise ValueError('La exportación contiene fórmulas; se requieren valores originales.')
                found = cell.find('m:v', NS)
                value = found.text if found is not None and found.text else ''
                if cell.get('t') == 's' and value:
                    value = strings[int(value)]
                elif cell.get('t') == 'inlineStr':
                    value = ''.join(cell.find('m:is', NS).itertext())
                column = re.sub(r'\d', '', cell.get('r', ''))
                cells[column] = value
            rows.append(cells)
    if not rows or [normalize(rows[0].get(c, '')) for c in 'ABCDEFGH'] != HEADERS:
        raise ValueError('Las columnas no corresponden a la exportación de Consumos de Innova.')
    records = []
    total = None
    count = None
    for row in rows[1:]:
        line = row.get('A', '').strip()
        if not any(row.values()):
            continue
        if re.fullmatch(r'#\s*\d+', line):
            if total is not None:
                raise ValueError('Hay más de una fila de resumen.')
            count = int(re.search(r'\d+', line).group())
            total = quantity(row.get('H', ''))[0]
            continue
        if not re.fullmatch(r'SL-[A-Z0-9-]{1,80}', line):
            raise ValueError('Número de línea inválido o resumen desconocido.')
        name = row.get('B', '').strip()
        if not name or len(name) > 300:
            raise ValueError('Nombre de línea inválido.')
        static, static_unlimited = quantity(row.get('D', ''), True)
        dynamic, dynamic_unlimited = quantity(row.get('E', ''), True)
        kit = re.search(r'\bKIT[A-Z0-9]+\b', name.upper())
        records.append(dict(line_number=line, name=name, kit=kit.group() if kit else None, active=boolean(row.get('C', '')), static_limit_gb=static, static_unlimited=static_unlimited, dynamic_limit_gb=dynamic, dynamic_unlimited=dynamic_unlimited, additional_gb=quantity(row.get('F', ''))[0], paused=boolean(row.get('G', '')), used_gb=quantity(row.get('H', ''))[0]))
    if not records or len(records) > 5000 or count != len(records) or total is None:
        raise ValueError('La exportación está incompleta o no incluye un resumen verificable.')
    return dict(schema_version=1, source='innova', retrieval='xlsx_export', period_label='Mes actual al exportar', reported_count=count, reported_used_gb=total, rows=records)

if __name__ == '__main__':
    try:
        if len(sys.argv) != 2:
            raise ValueError('Se requiere un archivo XLSX exportado por Innova.')
        print(json.dumps(read_export(sys.argv[1]), ensure_ascii=True))
    except Exception as error:
        print('No se pudo leer la exportación: ' + (str(error) if isinstance(error, ValueError) else 'archivo inválido o estructura no admitida.'), file=sys.stderr)
        sys.exit(1)
