import { spawn } from 'node:child_process';
import { ControlError } from './security.mjs';

const script = String.raw`& {
    $ErrorActionPreference = 'Stop'
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    try {
        Add-Type -AssemblyName System.Windows.Forms
        Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class WorkspaceFolderPicker {
    [ComImport, Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")]
    private class FileOpenDialog {}

    // IFileOpenDialog inherits IFileDialog. Keep its vtable order through GetResult.
    [ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr owner);
        void SetFileTypes(uint count, IntPtr filters);
        void SetFileTypeIndex(uint index);
        void GetFileTypeIndex(out uint index);
        void Advise(IntPtr events, out uint cookie);
        void Unadvise(uint cookie);
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IntPtr folder);
        void SetFolder(IntPtr folder);
        void GetFolder(out IntPtr folder);
        void GetCurrentSelection(out IntPtr item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName(out IntPtr name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler(IntPtr bindContext, ref Guid handler, ref Guid iid, out IntPtr result);
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint kind, out IntPtr name);
    }

    public static string Pick() {
        const uint FOS_PICKFOLDERS = 0x20, FOS_FORCEFILESYSTEM = 0x40, FOS_PATHMUSTEXIST = 0x800;
        const uint SIGDN_FILESYSPATH = 0x80058000;
        var dialog = (IFileOpenDialog)new FileOpenDialog();
        try {
            uint uintOptions;
            dialog.GetOptions(out uintOptions);
            dialog.SetOptions(uintOptions | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
            dialog.SetTitle("\u9009\u62E9\u5DE5\u4F5C\u533A\u6587\u4EF6\u5939");
            using (var owner = new Form { TopMost = true, ShowInTaskbar = false, Opacity = 0,
                                         FormBorderStyle = FormBorderStyle.None, Width = 1, Height = 1,
                                         StartPosition = FormStartPosition.CenterScreen }) {
                owner.Show();
                owner.Activate();
                int hr = dialog.Show(owner.Handle);
                if (hr == unchecked((int)0x800704C7)) return null;
                Marshal.ThrowExceptionForHR(hr);
                IShellItem item;
                dialog.GetResult(out item);
                try {
                    IntPtr name;
                    item.GetDisplayName(SIGDN_FILESYSPATH, out name);
                    try { return Marshal.PtrToStringUni(name); }
                    finally { Marshal.FreeCoTaskMem(name); }
                } finally { Marshal.ReleaseComObject(item); }
            }
        } finally { Marshal.ReleaseComObject(dialog); }
    }
}
'@
        $path = [WorkspaceFolderPicker]::Pick()
        if ($null -eq $path) { [Console]::WriteLine('CANCELLED') }
        elseif ($path -notmatch '^[a-zA-Z]:[\\/]' -or [System.IO.DriveInfo]::new($path.Substring(0, 3)).DriveType -eq 'Network') {
            [Console]::WriteLine('NOT_LOCAL')
        } else { [Console]::WriteLine($path) }
        exit 0
    } catch {
        exit 1
    }
}

`;

const failed = () => new ControlError(500, 'FOLDER_PICKER_FAILED', '无法打开系统文件夹选择窗口，请重试');

function runPicker() {
  if (process.platform !== 'win32') {
    throw new ControlError(501, 'FOLDER_PICKER_UNSUPPORTED', '新建工作区需要 Windows 文件夹选择窗口');
  }
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', '-'],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    let output = '';
    let timedOut = false;
    const deadline = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 180_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stdin.on('error', () => { child.kill('SIGKILL'); });
    child.once('error', () => { clearTimeout(deadline); reject(failed()); });
    child.once('close', code => {
      clearTimeout(deadline);
      if (timedOut) return reject(new ControlError(504, 'FOLDER_PICKER_TIMEOUT', '选择文件夹超时，请重试'));
      const result = output.replace(/^\uFEFF/, '').replace(/\r?\n$/, '');
      if (code !== 0 || !result) return reject(failed());
      if (result === 'NOT_LOCAL') return reject(new ControlError(400, 'INVALID_PATH', '请选择本机目录'));
      resolve(result === 'CANCELLED' ? null : result);
    });
    child.stdin.end(script);
  });
}

let picking = false;

export async function pickFolder(execute = runPicker) {
  if (picking) throw new ControlError(409, 'FOLDER_PICKER_BUSY', '系统文件夹选择窗口已打开');
  picking = true;
  try { return await execute(); }
  finally { picking = false; }
}
