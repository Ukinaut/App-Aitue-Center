$ErrorActionPreference = 'Stop'
$projectDir = Split-Path -Parent $PSScriptRoot
$sourceDir = Join-Path $projectDir 'preview/reverse-api-engineer'
$runtimeDir = Join-Path $projectDir 'preview/rae-runtime'
$revision = 'ab9919b652eca1c7b323c3f7c7b37ded3cef12a0'
New-Item -ItemType Directory -Force -Path (Join-Path $projectDir 'preview') | Out-Null
if (-not (Test-Path -LiteralPath $sourceDir)) {
    git clone --no-checkout https://github.com/kalil0321/reverse-api-engineer.git $sourceDir
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo descargar Reverse API Engineer.' }
    git -C $sourceDir fetch --depth 1 origin $revision
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo obtener la revisión verificada.' }
    git -C $sourceDir checkout --detach $revision
    if ($LASTEXITCODE -ne 0) { throw 'No se pudo seleccionar la revisión verificada.' }
}
$actualRevision = git -C $sourceDir rev-parse HEAD
if ($LASTEXITCODE -ne 0 -or $actualRevision -ne $revision) { throw 'La copia existente de Reverse API Engineer no coincide con la revisión verificada.' }
if (-not (Test-Path -LiteralPath (Join-Path $runtimeDir 'Scripts/python.exe'))) {
    python -m venv $runtimeDir
    if ($LASTEXITCODE -ne 0) { throw 'Se requiere Python 3.11 o posterior.' }
}
& (Join-Path $runtimeDir 'Scripts/python.exe') -m pip install --disable-pip-version-check 'playwright==1.64.0' 'playwright-stealth==2.0.3' 'rich==15.0.0' 'httpx2==2.16.0'
if ($LASTEXITCODE -ne 0) { throw 'No se pudieron instalar las dependencias del capturador.' }
Write-Output 'Capturador preparado. Se requiere Google Chrome instalado. Configurar TELESPAZIO_EMAIL, TELESPAZIO_PASSWORD y TELESPAZIO_PYTHON en el .env privado y reiniciar el servidor.'
