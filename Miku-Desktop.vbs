Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"
installJs = dir & "\node_modules\electron\install.js"

shell.CurrentDirectory = dir

If Not fso.FileExists(electronExe) And fso.FileExists(installJs) Then
  shell.Run "node """ & installJs & """", 1, True
End If

If fso.FileExists(electronExe) Then
  shell.Run """" & electronExe & """ .", 0, False
Else
  MsgBox "Electron belum siap. Jalankan 'npm install' terlebih dahulu di folder:" & vbCrLf & dir, 48, "MIKU-01 Desktop"
End If
