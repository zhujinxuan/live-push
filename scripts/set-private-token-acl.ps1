[CmdletBinding()]
param([Parameter(Mandatory)][string]$TokenPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$acl = [System.Security.AccessControl.FileSecurity]::new()
$userSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
# Replace only the DACL: protected, with one file read/write allow rule.
$acl.SetSecurityDescriptorSddlForm(
  "D:P(A;;FRFW;;;$userSid)",
  [System.Security.AccessControl.AccessControlSections]::Access
)
# Persist only the modified Access section, without requesting audit (SACL) privileges.
if ($PSVersionTable.PSEdition -eq "Desktop") {
  [System.IO.File]::SetAccessControl($TokenPath, $acl)
} else {
  [System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.FileInfo]::new($TokenPath), $acl)
}
