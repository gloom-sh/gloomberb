# Run the production screenshot assertion on the actual stalled window.
$Tokens = $null
$Errors = $null
$Ast = [System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path "scripts/verify-windows-desktop.ps1"), [ref]$Tokens, [ref]$Errors)
foreach ($Name in @("Get-ScreenshotStats","Assert-ScreenshotHasContent")) {
  $Function = $Ast.Find({ param($Node) $Node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $Node.Name -eq $Name }, $false)
  Invoke-Expression $Function.Extent.Text
}
Add-Type -AssemblyName System.Drawing
$Shot = Get-ChildItem frames/stall-*.png | Sort-Object { [int]$_.BaseName.Split('-')[-1] } | Select-Object -Last 1
$Reason = $null
try { Assert-ScreenshotHasContent $Shot.FullName "Stalled page" } catch { $Reason = $_.Exception.Message }
if ($Reason -notlike "Stalled page screenshot appears blank:*") { throw "Stalled page was not rejected as blank: $Reason" }
$Reason | Set-Content frames/blank-check.txt
$Reason
$Content = Get-ChildItem frames/cold-*.png | Sort-Object { [int]$_.BaseName.Split('-')[-1] } | Select-Object -Last 1
Assert-ScreenshotHasContent $Content.FullName "Cold start"
