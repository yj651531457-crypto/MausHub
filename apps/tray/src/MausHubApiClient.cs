using System;
using System.Collections.Generic;
using System.Net.Http;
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

        public MausHubApiClient(string controlUrl = "http://127.0.0.1:18890", string supervisorUrl = "http://127.0.0.1:18891")
        {
            ControlUrl = controlUrl.TrimEnd('/');
            SupervisorUrl = supervisorUrl.TrimEnd('/');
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
