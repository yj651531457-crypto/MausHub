Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(scriptDir)
trayExe = fso.BuildPath(repoDir, "apps\tray\dist\MausHubTray.exe")
shell.Run """" & trayExe & """", 0, False
