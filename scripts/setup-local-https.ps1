$ErrorActionPreference = 'Stop'

$projectRoot = Resolve-Path (Join-Path $PSScriptRoot '..')
$certificateDirectory = Join-Path $projectRoot 'certs'
$pfxPath = Join-Path $certificateDirectory 'server.pfx'
$passwordPath = Join-Path $certificateDirectory 'server-password.txt'
$rootCertificatePath = Join-Path $certificateDirectory 'at-taqwa-root.cer'
$httpPort = if ($env:PORT) { [int]$env:PORT } else { 4317 }
$httpsPort = if ($env:HTTPS_PORT) { [int]$env:HTTPS_PORT } else { $httpPort + 1 }

if (Test-Path $pfxPath) {
  throw 'Sertifikat HTTPS sudah ada. Hapus hanya jika memang ingin membuat ulang dan memasang sertifikat baru di semua perangkat.'
}

$wifiAddress = Get-NetIPAddress -InterfaceAlias 'Wi-Fi' -AddressFamily IPv4 -AddressState Preferred |
  Where-Object { $_.IPAddress -notlike '169.254.*' } |
  Select-Object -First 1
if (-not $wifiAddress) {
  throw 'Alamat IPv4 Wi-Fi tidak ditemukan. Hubungkan komputer ke Wi-Fi masjid lalu coba lagi.'
}

$computerName = $env:COMPUTERNAME
$certificateAuthority = $null
$serverCertificate = $null
New-Item -ItemType Directory -Path $certificateDirectory -Force | Out-Null

try {
  $certificateAuthority = New-SelfSignedCertificate `
    -Type Custom `
    -Subject 'CN=At-Taqwa Local Wi-Fi Root CA' `
    -KeyAlgorithm RSA `
    -KeyLength 3072 `
    -HashAlgorithm SHA256 `
    -KeyUsage CertSign, CRLSign, DigitalSignature `
    -KeyUsageProperty Sign `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -TextExtension @('2.5.29.19={critical}{text}ca=1&pathlength=0') `
    -NotAfter (Get-Date).AddYears(5)

  $subjectAlternativeNames = "2.5.29.17={text}DNS=$computerName.local&DNS=$computerName&IPAddress=$($wifiAddress.IPAddress)"
  $serverCertificate = New-SelfSignedCertificate `
    -Type SSLServerAuthentication `
    -Subject "CN=$computerName.local" `
    -Signer $certificateAuthority `
    -KeyAlgorithm RSA `
    -KeyLength 2048 `
    -HashAlgorithm SHA256 `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -TextExtension @($subjectAlternativeNames) `
    -NotAfter (Get-Date).AddYears(2)

  $password = [Guid]::NewGuid().ToString('N')
  $securePassword = ConvertTo-SecureString $password -AsPlainText -Force
  Export-PfxCertificate -Cert $serverCertificate -FilePath $pfxPath -Password $securePassword -ChainOption EndEntityCertOnly -Force | Out-Null
  Export-Certificate -Cert $certificateAuthority -FilePath $rootCertificatePath -Type CERT -Force | Out-Null
  $rootStore = New-Object Security.Cryptography.X509Certificates.X509Store('Root', 'CurrentUser')
  $rootStore.Open([Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
  try {
    $rootStore.Add([Security.Cryptography.X509Certificates.X509Certificate2]::new($rootCertificatePath))
  } finally {
    $rootStore.Close()
  }
  [IO.File]::WriteAllText($passwordPath, $password, (New-Object Text.UTF8Encoding($false)))

  $identity = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $systemIdentity = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
  $administratorsIdentity = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
  $directoryAcl = New-Object Security.AccessControl.DirectorySecurity
  $directoryAcl.SetAccessRuleProtection($true, $false)
  $directoryAcl.SetOwner($identity)
  foreach ($allowedIdentity in @($identity, $systemIdentity, $administratorsIdentity)) {
    $accessRule = New-Object Security.AccessControl.FileSystemAccessRule(
      $allowedIdentity,
      [Security.AccessControl.FileSystemRights]::FullControl,
      [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
      [Security.AccessControl.PropagationFlags]::None,
      [Security.AccessControl.AccessControlType]::Allow
    )
    $directoryAcl.AddAccessRule($accessRule)
  }
  Set-Acl -Path $certificateDirectory -AclObject $directoryAcl

  Write-Output "Sertifikat HTTPS dibuat untuk https://$($wifiAddress.IPAddress):$httpsPort dan https://$computerName.local:$httpsPort"
  Write-Output "Sertifikat publik untuk dipasang di HP: http://$($wifiAddress.IPAddress):$httpPort/at-taqwa-root.cer"
  Write-Output "Sidik jari CA: $($certificateAuthority.Thumbprint)"
} catch {
  if (Test-Path $pfxPath) { Remove-Item -LiteralPath $pfxPath -Force }
  if (Test-Path $passwordPath) { Remove-Item -LiteralPath $passwordPath -Force }
  if (Test-Path $rootCertificatePath) { Remove-Item -LiteralPath $rootCertificatePath -Force }
  if ($serverCertificate) {
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($serverCertificate.Thumbprint)" -ErrorAction SilentlyContinue
  }
  if ($certificateAuthority) {
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($certificateAuthority.Thumbprint)" -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "Cert:\CurrentUser\Root\$($certificateAuthority.Thumbprint)" -ErrorAction SilentlyContinue
  }
  throw
}
