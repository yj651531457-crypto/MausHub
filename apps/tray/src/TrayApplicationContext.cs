using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Windows.Forms;

namespace MausHubTray
{
    internal sealed class TrayApplicationContext : ApplicationContext
    {
        private readonly NotifyIcon _notifyIcon;
        private readonly MausHubApiClient _api = new MausHubApiClient();
        private readonly Timer _pollTimer = new Timer();

        private readonly ToolStripMenuItem _overallStatusItem = new ToolStripMenuItem("总体状态：检查中...") { Enabled = false };
        private readonly ToolStripMenuItem _activeTasksItem = new ToolStripMenuItem("当前运行任务：0") { Enabled = false };
        private readonly ToolStripMenuItem _pauseItem = new ToolStripMenuItem("暂停接收新任务");
        private readonly ToolStripMenuItem _maintenanceItem = new ToolStripMenuItem("进入维护模式");

        private bool _intakePaused;
        private bool _maintenanceMode;

        public TrayApplicationContext()
        {
            var menu = new ContextMenuStrip();
            var openAdmin = new ToolStripMenuItem("打开管理后台", null, (s, e) => OpenUrl(_api.GetDashboardLaunchUrl()));
            _pauseItem.Click += async (s, e) =>
            {
                try { await _api.PostJsonAsync(_api.SupervisorUrl + "/mode/pause", new { paused = !_intakePaused }); } catch { }
                await RefreshStatusAsync();
            };

            var serviceMenu = new ToolStripMenuItem("服务管理");
            serviceMenu.DropDownItems.Add("重启 MausHub 服务", null, async (s, e) =>
            {
                try { await _api.PostJsonAsync(_api.SupervisorUrl + "/services/maushub-server/restart", new { }); } catch { }
                await RefreshStatusAsync();
            });
            serviceMenu.DropDownItems.Add("立即加密备份", null, async (s, e) =>
            {
                try { await _api.PostJsonAsync(_api.ControlUrl + "/api/backup/run", new { }); } catch { }
            });

            var viewErrors = new ToolStripMenuItem("查看人工确认与日志", null, (s, e) => OpenUrl(_api.GetDashboardLaunchUrl("#diagnostics")));
            _maintenanceItem.Click += async (s, e) =>
            {
                try { await _api.PostJsonAsync(_api.SupervisorUrl + "/mode/maintenance", new { enabled = !_maintenanceMode }); } catch { }
                await RefreshStatusAsync();
            };
            var exitItem = new ToolStripMenuItem("退出托盘", null, (s, e) => ExitThread());

            menu.Items.Add(_overallStatusItem);
            menu.Items.Add(_activeTasksItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(openAdmin);
            menu.Items.Add(_pauseItem);
            menu.Items.Add(serviceMenu);
            menu.Items.Add(viewErrors);
            menu.Items.Add(_maintenanceItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(exitItem);

            _notifyIcon = new NotifyIcon
            {
                Icon = LoadTrayIcon(),
                Text = "MausHub 控制托盘",
                ContextMenuStrip = menu,
                Visible = true,
            };
            _notifyIcon.DoubleClick += (s, e) => OpenUrl(_api.GetDashboardLaunchUrl());

            _pollTimer.Interval = 5000;
            _pollTimer.Tick += async (s, e) => await RefreshStatusAsync();
            _pollTimer.Start();
            var initial = RefreshStatusAsync();
        }

        private async System.Threading.Tasks.Task RefreshStatusAsync()
        {
            var snap = await _api.FetchOverviewAsync();
            if (snap == null)
            {
                _overallStatusItem.Text = "总体状态：离线 / 未连接";
                _activeTasksItem.Text = "当前运行任务：-";
                _notifyIcon.Text = "MausHub (未连接)";
                return;
            }

            _intakePaused = snap.IntakePaused;
            _maintenanceMode = snap.MaintenanceMode;

            var statusText = snap.MaintenanceMode ? "维护模式" : (snap.Ok ? "系统正常" : "需关注");
            _overallStatusItem.Text = "总体状态：" + statusText + " (待确认 " + snap.OpenConfirmationCount + ")";
            _activeTasksItem.Text = "当前运行任务：" + snap.ActiveTaskCount;
            _pauseItem.Text = snap.IntakePaused ? "恢复接收新任务" : "暂停接收新任务";
            _maintenanceItem.Text = snap.MaintenanceMode ? "退出维护模式" : "进入维护模式";
            _notifyIcon.Text = "MausHub - " + statusText + " | 任务 " + snap.ActiveTaskCount;
        }

        private static Icon LoadTrayIcon()
        {
            try
            {
                var customPath = Environment.GetEnvironmentVariable("MAUSHUB_TRAY_ICON_PATH");
                var candidates = new[]
                {
                    customPath,
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "openmausbot", "OpenMausBot.exe"),
                };
                foreach (var p in candidates)
                {
                    if (!string.IsNullOrWhiteSpace(p) && File.Exists(p))
                    {
                        var extracted = Icon.ExtractAssociatedIcon(p);
                        if (extracted != null) return extracted;
                    }
                }
            }
            catch { }
            return SystemIcons.Application;
        }

        private static void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }

        protected override void ExitThreadCore()
        {
            _pollTimer.Stop();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _api.Dispose();
            base.ExitThreadCore();
        }
    }
}
