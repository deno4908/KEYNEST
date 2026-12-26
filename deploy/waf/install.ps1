param([string]$WebHost = '110.172.29.103', [switch]$Diagnose)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if ($WebHost -notmatch '^[a-zA-Z0-9][a-zA-Z0-9.-]*$') { throw 'Invalid WEB host.' }
$files = @{}
foreach ($name in @('install.py', 'check_rules.py', 'nginx_policy.py', 'keynest-before.conf', 'keynest-rules.conf')) {
    $files[$name] = [IO.File]::ReadAllText((Join-Path $PSScriptRoot $name), [Text.Encoding]::UTF8)
}
$bytes = [Text.Encoding]::UTF8.GetBytes(($files | ConvertTo-Json -Compress))
$memory = [IO.MemoryStream]::new()
$gzip = [IO.Compression.GZipStream]::new($memory, [IO.Compression.CompressionMode]::Compress, $true)
$gzip.Write($bytes, 0, $bytes.Length)
$gzip.Dispose()
$package = $memory.ToArray()
$memory.Dispose()
$digest = [Security.Cryptography.SHA256]::Create()
try { $hash = ([BitConverter]::ToString($digest.ComputeHash($package))).Replace('-', '').ToLowerInvariant() }
finally { $digest.Dispose() }
$program = @'
import base64,gzip,hashlib,json,os,subprocess,tempfile
from pathlib import Path
os.umask(0o077)
data=base64.b64decode('__PACKAGE__',validate=True)
if hashlib.sha256(data).hexdigest()!='__HASH__': raise SystemExit('CUSTOM_WAF_STOPPED: PACKAGE_CHECKSUM_FAILED')
files=json.loads(gzip.decompress(data))
if set(files)!={'install.py','check_rules.py','nginx_policy.py','keynest-before.conf','keynest-rules.conf'}: raise SystemExit('CUSTOM_WAF_STOPPED: PACKAGE_INVALID')
with tempfile.TemporaryDirectory(prefix='keynest-custom-waf.',dir='/root') as directory:
    work=Path(directory)
    for name,text in files.items():
        if not isinstance(text,str) or len(text)>100000: raise SystemExit('CUSTOM_WAF_STOPPED: PACKAGE_INVALID')
        target=work/name
        target.write_text(text,encoding='utf-8');target.chmod(0o600)
    raise SystemExit(subprocess.run(['python3',str(work/'install.py')] + __ARGS__,timeout=240).returncode)
'@
$program = $program.Replace('__PACKAGE__', [Convert]::ToBase64String($package)).Replace('__HASH__', $hash)
$program = $program.Replace('__ARGS__', $(if ($Diagnose) { "['--diagnose']" } else { '[]' }))
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($program))
$remoteCommand = "python3 -c 'import base64,sys;exec(base64.b64decode(sys.argv[1]))' $encoded"
if ($remoteCommand.Length -gt 30000) { throw 'Package exceeds the single-connection command limit.' }
if ($Diagnose) {
    Write-Host 'Read-only WAF diagnosis on WEB. One SSH password prompt.'
    Write-Host 'Tests synthetic fixtures on isolated loopback servers: custom rules only, existing CRS, then both together.'
    Write-Host 'Reports fixed fixture names, HTTP statuses, numeric rule IDs and error flags only. No production config changes or reload.'
} else {
    Write-Host 'Install custom KEYNEST ModSecurity rules on WEB. One SSH password prompt.'
    Write-Host 'Tests the real connector on loopback with and without the current CRS, then backs up, validates and reloads Nginx.'
    Write-Host 'Sets bounded chat upload limits in the existing proxy; other API body limits and inherited headers/rate budgets stay in place.'
    Write-Host 'Preserves CRS, rate budgets, Studio, provider callbacks and private chat uploads. Rolls back failed activation.'
}
Write-Host 'No SQL, IP exemptions, raw log output, backend restart or DNS changes.'
& ssh -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4 "root@$WebHost" $remoteCommand
if ($LASTEXITCODE -ne 0) {
    if ($Diagnose) { throw 'WAF diagnosis did not complete. Send only the final CUSTOM_WAF_STOPPED label.' }
    throw 'Custom WAF was not confirmed. Send the filtered KEYNEST_WAF_FIXTURE_REJECTED line and final CUSTOM_WAF_STOPPED label only.'
}
