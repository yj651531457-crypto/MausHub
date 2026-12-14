Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(scriptDir)
supEntry = fso.BuildPath(repoDir, "apps\supervisor\dist\index.js")
shell.Run "node """ & supEntry & """", 0, False
