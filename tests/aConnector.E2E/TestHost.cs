using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace aConnector.E2E
{
    // Kestrel: отдаёт web/ и держит тупой релей /signal с семантикой PeerJS.
    public sealed class TestHost : IAsyncDisposable
    {
        public int Port;
        public string BaseUrl { get { return "http://127.0.0.1:" + Port; } }
        public string SignalUrl { get { return "ws://127.0.0.1:" + Port + "/signal"; } }
        private WebApplication _app;

        private sealed class Client { public string Id; public WebSocket Ws; }
        private readonly ConcurrentDictionary<string, Client> _clients = new ConcurrentDictionary<string, Client>();
        private readonly ConcurrentDictionary<WebSocket, byte> _live = new ConcurrentDictionary<WebSocket, byte>();
        private volatile bool _signalOn = true;

        // тестовый рубильник: /signalctl?on=0 рвёт все сокеты и отдаёт 503
        private void SignalCtl(HttpContext ctx)
        {
            bool on = ctx.Request.Query["on"] != "0";
            _signalOn = on;
            if (!on)
                foreach (var w in _live.Keys.ToArray())
                    try { w.Abort(); } catch { }
            ctx.Response.StatusCode = 204;
        }

        public async Task Start(string webDir)
        {
            var b = WebApplication.CreateBuilder();
            b.Logging.SetMinimumLevel(LogLevel.Error);
            b.WebHost.UseUrls("http://127.0.0.1:0");
            _app = b.Build();
            _app.UseWebSockets();
            _app.UseDefaultFiles(new DefaultFilesOptions
            {
                FileProvider = new PhysicalFileProvider(webDir),
                DefaultFileNames = new List<string> { "index.html" }
            });
            _app.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(webDir) });
            _app.Map("/signal", Signal);
            _app.Map("/signalctl", SignalCtl);
            await _app.StartAsync();
            var uri = new Uri(_app.Urls.First());
            Port = uri.Port;
        }

        private async Task Signal(HttpContext ctx)
        {
            if (!ctx.WebSockets.IsWebSocketRequest) { ctx.Response.StatusCode = 400; return; }
            if (!_signalOn) { ctx.Response.StatusCode = 503; return; }
            var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            _live.TryAdd(ws, 0);
            var self = new Client { Ws = ws };
            var buf = new byte[64 * 1024];
            var ms = new System.IO.MemoryStream();
            try
            {
                while (ws.State == WebSocketState.Open)
                {
                    ms.SetLength(0);
                    WebSocketReceiveResult r;
                    do
                    {
                        r = await ws.ReceiveAsync(new ArraySegment<byte>(buf), CancellationToken.None);
                        if (r.MessageType == WebSocketMessageType.Close) goto done;
                        ms.Write(buf, 0, r.Count);
                    } while (!r.EndOfMessage);
                    var text = Encoding.UTF8.GetString(ms.ToArray());
                    // keep-alive клиента (как у воркера): 'ping' -> 'pong'
                    if (text == "ping")
                    {
                        await ws.SendAsync(Encoding.UTF8.GetBytes("pong"), WebSocketMessageType.Text, true, CancellationToken.None);
                        continue;
                    }
                    var msg = JsonDocument.Parse(text).RootElement;
                    string op = msg.GetProperty("op").GetString();
                    switch (op)
                    {
                        case "register":
                        {
                            string id = msg.GetProperty("id").GetString();
                            self.Id = id;
                            if (!_clients.TryAdd(id, self)) await Send(ws, new { op = "taken" });
                            else await Send(ws, new { op = "registered", id });
                            break;
                        }
                        case "connect":
                        {
                            string to = msg.GetProperty("to").GetString();
                            object meta = msg.TryGetProperty("meta", out var mv) ? (object)mv : null;
                            string cid = msg.TryGetProperty("cid", out var cv) ? cv.GetString() : null;
                            if (_clients.TryGetValue(to, out var dst))
                                await Send(dst.Ws, new { op = "conn", peer = self.Id, meta, cid });
                            else
                                await Send(ws, new { op = "connect-fail", to });
                            break;
                        }
                        case "msg":
                        {
                            string to = msg.GetProperty("to").GetString();
                            var data = msg.GetProperty("data");
                            string cid = msg.TryGetProperty("cid", out var cv) ? cv.GetString() : null;
                            if (_clients.TryGetValue(to, out var dst))
                                await Send(dst.Ws, new { op = "msg", from = self.Id, data, cid });
                            break;
                        }
                        case "close":
                        {
                            string to = msg.GetProperty("to").GetString();
                            string cid = msg.TryGetProperty("cid", out var cv) ? cv.GetString() : null;
                            if (_clients.TryGetValue(to, out var dst))
                                await Send(dst.Ws, new { op = "closed", peer = self.Id, cid });
                            break;
                        }
                    }
                }
            }
            catch { }
        done:
            _live.TryRemove(ws, out _);
            if (self.Id != null) _clients.TryRemove(self.Id, out _);
            try { ws.Dispose(); } catch { }
        }

        private static Task Send(WebSocket ws, object m)
        {
            var bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(m));
            try { return ws.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, CancellationToken.None); }
            catch { return Task.CompletedTask; }
        }

        public async ValueTask DisposeAsync()
        {
            if (_app != null) { try { await _app.StopAsync(); await _app.DisposeAsync(); } catch { } }
        }
    }
}
