$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'patch.mjs') @args
exit $LASTEXITCODE
