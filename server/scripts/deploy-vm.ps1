$ErrorActionPreference = 'Stop'
$serverDir = Split-Path -Parent $PSScriptRoot

Push-Location $serverDir
try {
  Write-Host 'Uploading server/ to subio-vm:~/subio-server...'
  $archive = Join-Path $env:TEMP ('subio-server-' + [guid]::NewGuid().ToString('N') + '.tar.gz')
  try {
    tar --exclude='node_modules' --exclude='dist' --exclude='.env' -czf $archive .
    if ($LASTEXITCODE -ne 0) { throw 'Archive creation failed' }
    scp $archive 'subio-vm:/tmp/subio-server.tar.gz'
    if ($LASTEXITCODE -ne 0) { throw 'SCP upload failed' }
    ssh subio-vm 'mkdir -p ~/subio-server && tar -xzf /tmp/subio-server.tar.gz -C ~/subio-server && rm -f /tmp/subio-server.tar.gz'
    if ($LASTEXITCODE -ne 0) { throw 'Remote extract failed' }
  } finally {
    if (Test-Path $archive) { Remove-Item $archive -Force }
  }

  Write-Host 'Ensuring ~/subio-server/.env exists on subio-vm...'
  ssh subio-vm 'sed -i "s/\r$//" ~/subio-server/scripts/init-env.sh && bash ~/subio-server/scripts/init-env.sh'
  if ($LASTEXITCODE -ne 0) { throw 'Env initialization failed' }

  Write-Host 'Building and starting containers on subio-vm...'
  ssh subio-vm 'cd ~/subio-server && docker compose up -d --build && docker compose ps'
  if ($LASTEXITCODE -ne 0) { throw 'Docker compose failed' }
} finally {
  Pop-Location
}
