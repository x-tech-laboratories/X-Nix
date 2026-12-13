# The server starts and answers its health and readiness checks, an agent on another machine dials in over TLS and
# shows as connected, and it outlives a restart of the server, dialling in again on its own.
{ common, ... }:
{
  name = "x-nix-agent";

  nodes = {
    inherit (common) server agent;
  };

  testScript = ''
    import json

    def api(path, *flags):
        return json.loads(server.succeed(f"curl -sf -b /tmp/cookies {' '.join(flags)} http://127.0.0.1:7720{path}"))

    def connected():
        return {entry["host"]: entry["status"] is not None for entry in api("/api/agents")}

    def invocation(machine, unit):
        return machine.succeed(f"systemctl show --value -p InvocationID {unit}").strip()

    start_all()

    with subtest("the server answers its health and readiness checks"):
        server.wait_for_unit("x-nix.service")
        server.wait_for_open_port(7720)
        health = api("/api/health")
        assert health["name"] == "X-Nix", health
        assert health["server_name"] == "server", health
        server.wait_until_succeeds("curl -sf http://127.0.0.1:7720/api/ready")

    with subtest("the fleet's routes need a sign-in"):
        server.fail("curl -sf http://127.0.0.1:7720/api/agents")
        server.succeed(
            "curl -sf -c /tmp/cookies -H 'content-type: application/json' "
            + "-d '{\"name\": \"admin\", \"password\": \"${common.password}\"}' http://127.0.0.1:7720/api/login"
        )

    with subtest("both agents dial in, the other host's over TLS with the server's signature"):
        agent.wait_for_unit("x-nix-agent.service")
        server.wait_until_succeeds("curl -sf -b /tmp/cookies http://127.0.0.1:7720/api/agents | grep -q '\"host\":\"agent\",\"status\":{'", timeout=120)
        # The server's own agent may dial before the server listens, so it is waited for too rather than assumed back by now.
        server.wait_until_succeeds("curl -sf -b /tmp/cookies http://127.0.0.1:7720/api/agents | grep -q '\"host\":\"server\",\"status\":{'", timeout=120)
        assert connected() == {"server": True, "agent": True}, connected()

    with subtest("a reload reads the config again without restarting the server"):
        before = invocation(server, "x-nix.service")
        server.succeed("systemctl reload x-nix.service")
        server.wait_until_succeeds("journalctl -u x-nix.service | grep -q 'Read the config again'", timeout=30)
        assert invocation(server, "x-nix.service") == before, "the server restarted"
        api("/api/health")

    with subtest("the agent outlives a restart of the server and dials in again"):
        before = invocation(agent, "x-nix-agent.service")
        server.systemctl("restart x-nix.service")
        server.wait_for_open_port(7720)
        server.succeed(
            "curl -sf -c /tmp/cookies -H 'content-type: application/json' "
            + "-d '{\"name\": \"admin\", \"password\": \"${common.password}\"}' http://127.0.0.1:7720/api/login"
        )
        server.wait_until_succeeds("curl -sf -b /tmp/cookies http://127.0.0.1:7720/api/agents | grep -q '\"host\":\"agent\",\"status\":{'", timeout=120)
        assert invocation(agent, "x-nix-agent.service") == before, "the agent restarted"
  '';
}
