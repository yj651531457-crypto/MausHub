using System;
using System.Collections.Generic;
using System.IO;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace MausHubTray
{
    internal sealed class MausHubStatusSnapshot
    {
        public bool Ok { get; set; }
        public bool IntakePaused { get; set; }
        public bool MaintenanceMode { get; set; }
        public int ActiveTaskCount { get; set; }
        public int OpenConfirmationCount { get; set; }
    }

    internal sealed class MausHubApiClient : IDisposable
    {
        private readonly HttpClient _http = new HttpClient { Timeout = TimeSpan.FromSeconds(3) };
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();
        public string ControlUrl { get; private set; }
        public string SupervisorUrl { get; private set; }
        public string ControlToken { get; private set; }

        public MausHubApiClient(string controlUrl = "http://127.0.0.1:18890", string supervisorUrl = "http://127.0.0.1:18891")
        {
            ControlUrl = controlUrl.TrimEnd('/');
            SupervisorUrl = supervisorUrl.TrimEnd('/');
            ControlToken = LoadControlToken();
            if (!string.IsNullOrEmpty(ControlToken))
            {
                _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ControlToken);
            }
        }

        public string GetDashboardLaunchUrl(string hash = "")
        {
            var suffix = string.IsNullOrEmpty(hash) ? "" : (hash.StartsWith("#") ? hash : "#" + hash);
            if (!string.IsNullOrEmpty(ControlToken))
            {
                return ControlUrl + "/auth/bootstrap?token=" + Uri.EscapeDataString(ControlToken) + suffix;
            }
            return ControlUrl + "/" + suffix;
        }

        private string LoadControlToken()
        {
            try
            {
                var envToken = Environment.GetEnvironmentVariable("MAUSHUB_CONTROL_TOKEN");
                if (!string.IsNullOrWhiteSpace(envToken))
                {
                    return envToken.Trim();
                }

                var dataDir = Environment.GetEnvironmentVariable("MAUSHUB_DATA_DIR");
                if (string.IsNullOrWhiteSpace(dataDir))
                {
                    dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MausHub");
                }
                var secretsPath = Path.Combine(dataDir, "secrets.dpapi.json");
                if (!File.Exists(secretsPath))
                {
                    return null;
                }

                var map = _json.Deserialize<Dictionary<string, string>>(File.ReadAllText(secretsPath, Encoding.UTF8));
                if (map == null || !map.ContainsKey("control_api_token") || string.IsNullOrWhiteSpace(map["control_api_token"]))
                {
                    return null;
                }

                var cipher = Convert.FromBase64String(map["control_api_token"].Trim());
                var plain = ProtectedData.Unprotect(cipher, null, DataProtectionScope.CurrentUser);
                return Encoding.UTF8.GetString(plain).Trim();
            }
            catch
            {
                return null;
            }
        }

        public async Task<MausHubStatusSnapshot> FetchOverviewAsync()
        {
            try
            {
                var raw = await _http.GetStringAsync(ControlUrl + "/api/overview").ConfigureAwait(false);
                var map = _json.Deserialize<Dictionary<string, object>>(raw);
                return new MausHubStatusSnapshot
                {
                    Ok = map.ContainsKey("ok") && Convert.ToBoolean(map["ok"]),
                    IntakePaused = map.ContainsKey("intakePaused") && Convert.ToBoolean(map["intakePaused"]),
                    MaintenanceMode = map.ContainsKey("maintenanceMode") && Convert.ToBoolean(map["maintenanceMode"]),
                    ActiveTaskCount = map.ContainsKey("activeTaskCount") ? Convert.ToInt32(map["activeTaskCount"]) : 0,
                    OpenConfirmationCount = map.ContainsKey("openConfirmationCount") ? Convert.ToInt32(map["openConfirmationCount"]) : 0,
                };
            }
            catch
            {
                return null;
            }
        }

        public async Task PostJsonAsync(string url, object body)
        {
            var payload = _json.Serialize(body);
            using (var content = new StringContent(payload, Encoding.UTF8, "application/json"))
            {
                await _http.PostAsync(url, content).ConfigureAwait(false);
            }
        }

        public void Dispose()
        {
            _http.Dispose();
        }
    }
}
