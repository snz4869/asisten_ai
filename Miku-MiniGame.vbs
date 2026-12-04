Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"
gameDir = dir & "\mini-game"

shell.CurrentDirectory = dir

If fso.FileExists(electronExe) And fso.FolderExists(gameDir) Then
  shell.Run """" & electronExe & """ """ & gameDir & """", 1, False
Else
  MsgBox "Electron atau folder mini-game belum siap di:" & vbCrLf & dir, 48, "MIKU BEAT DASH"
End If
