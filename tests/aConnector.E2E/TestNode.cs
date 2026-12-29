using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace aConnector.E2E
{
    // Реальный Rust-узел: процесс aconn-testnode + WS-клиент для test.* RPC.
    public sealed class TestNode : IAsyncDisposable
    {
        public readonly string Root;
        public readonly int Port;
        private readonly System.Diagnostics.Process _proc;
        private int _idc;

        private TestNode(string root, int port, System.Diagnostics.Process proc)
        {
            Root = root; Port = port; _proc = proc;
        }

        public static async Task<TestNode> Start(string webDir, string name, int port, bool arm = true,
            string approveOrigin = null, bool blockQuic = false, string platform = null)
        {
            var exe = Path.Combine(webDir, "..", "target", "release", "aconn-testnode.exe");
            if (!File.Exists(exe))
                exe = Path.Combine(webDir, "..", "target", "debug", "aconn-testnode.exe");
            if (!File.Exists(exe)) throw new Exception("aconn-testnode.exe not found: " + exe);
            var root = Path.Combine(Path.GetTempPath(), "aconn_pc_" + name);
            Directory.CreateDirectory(root);
            var android = platform == "android";
            var args = "--root \"" + root + "\" --port " + port + " --arm " + (arm ? "yes" : "no") +
                " --folder \"" + (android ? Path.Combine(root, "Download") : root) + "\"" +
                (approveOrigin != null ? " --approve-origin \"" + approveOrigin + "\"" : "") +
                (blockQuic ? " --block-quic" : "") +
                (platform != null ? " --platform " + platform : "");
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = exe,
                Arguments = args,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
            };
            // loopback-кандидаты в quic для тестового окружения
            psi.Environment["ACONN_TEST"] = "1";
            var p = System.Diagnostics.Process.Start(psi);
            var n = new TestNode(root, port, p);
            var errFile = Path.Combine(webDir, "..", "tests", "out", "node_" + name + ".stderr.txt");
            try
            {
                var sw = new StreamWriter(errFile, false) { AutoFlush = true };
                _ = Task.Run(async () => sw.WriteLine(await p.StandardOutput.ReadToEndAsync()));
                _ = Task.Run(async () => sw.WriteLine(await p.StandardError.ReadToEndAsync()));
            }
            catch { }
            // ждём listen
            for (int i = 0; i < 100; i++)
            {
                try
                {
                    var c = new System.Net.Sockets.TcpClient();
                    await c.ConnectAsync("127.0.0.1", port);
                    c.Close();
                    // старый узел мог держать порт: убеждаемся, что слушает именно наш процесс
                    await Task.Delay(400);
                    if (p.HasExited)
                        throw new Exception("testnode exited after listen-check: " + await p.StandardError.ReadToEndAsync());
                    return n;
                }
                catch { await Task.Delay(150); if (p.HasExited) throw new Exception("testnode exited: " + await p.StandardError.ReadToEndAsync()); }
            }
            throw new Exception("testnode did not listen on " + port);
        }

        private async Task<ClientWebSocket> Sock(string origin)
        {
            var ws = new ClientWebSocket();
            ws.Options.SetRequestHeader("Origin", "aconn-e2e");
            await ws.ConnectAsync(new Uri("ws://127.0.0.1:" + Port + "/ws"), CancellationToken.None);
            return ws;
        }

        /// Call an op on the node; origin must be an approved one (host.BaseUrl).
        public async Task<JsonElement> Call(string origin, string op, object args = null)
        {
            var id = ++_idc;
            var req = JsonSerializer.Serialize(new { id, op, args = args ?? new { } });
            var ws = await Sock(origin);
            try
            {
                var cts = new CancellationTokenSource(TimeSpan.FromSeconds(20));
                await ws.SendAsync(Encoding.UTF8.GetBytes(req), WebSocketMessageType.Text, true, cts.Token);
                var buf = new byte[8 * 1024 * 1024];
                while (true)
                {
                    var ms = new MemoryStream();
                    WebSocketReceiveResult r;
                    do { r = await ws.ReceiveAsync(buf, cts.Token); ms.Write(buf, 0, r.Count); }
                    while (!r.EndOfMessage);
                    var doc = JsonDocument.Parse(ms.ToArray());
                    if (doc.RootElement.TryGetProperty("id", out var rid) && rid.GetInt32() == id)
                    {
                        if (doc.RootElement.GetProperty("ok").GetBoolean())
                            return doc.RootElement.GetProperty("result").Clone();
                        throw new Exception(op + " -> " + doc.RootElement.GetProperty("error").GetString());
                    }
                }
                throw new Exception(op + " timeout");
            }
            finally { try { ws.Abort(); } catch { } ws.Dispose(); }
        }

        public async Task<bool> Armed(string o) => (await Call(o, "test.armed")).GetProperty("armed").GetBoolean();
        public async Task ArmAnswer(string o, bool a) => await Call(o, "test.arm", new { answer = a });
        public async Task<List<JsonElement>> InputLog(string o)
            => (await Call(o, "test.recorded")).GetProperty("events").EnumerateArray().Select(e => e.Clone()).ToList();
        public async Task<(string kind, string data)> ClipGet(string o)
        {
            var v = await Call(o, "test.clip.get");
            return (v.TryGetProperty("kind", out var k) ? k.GetString() : "",
                    v.TryGetProperty("data", out var d) ? d.GetString() : "");
        }
        public async Task ClipSet(string o, string kind, string data) => await Call(o, "test.clip.set", new { kind, data });
        public async Task PushClip(string o, string kind, string data) => await Call(o, "test.clip.push", new { kind, data });
        public async Task PushDisarmed(string o, string reason) => await Call(o, "test.disarmed.push", new { reason });
        public async Task Approve(string o, string origin, bool allow) => await Call(o, "test.approve", new { origin, allow });
        public async Task<int> Asked(string o) => (await Call(o, "test.asked")).GetProperty("count").GetInt32();
        public async Task<bool> FsAllowed(string o) => (await Call(o, "test.fs.allowed")).GetProperty("allowed").GetBoolean();

        public ValueTask DisposeAsync()
        {
            try { _proc.Kill(); } catch { }
            return ValueTask.CompletedTask;
        }
    }
}
