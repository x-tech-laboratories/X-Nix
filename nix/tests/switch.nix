# A guarded switch, as the server runs it on another host's agent: the agent evaluates the deployment's flake, builds
# the system it names and activates it under a watchdog. With the host's health check failing the watchdog rolls the
# host back to the system it ran; once the check passes the switch is confirmed and kept.
#
# The flake names a system already in the agent's store, a specialisation of its own config, through a derivation that
# only links to it, so the VM evaluates and builds in seconds and needs no nixpkgs or network. It is a Git repository the
# server serves with git daemon, as a switch takes the evaluated system only from a remote flake fixed at a commit.
{ common, lib, ... }:
let
  healthy_file = "/var/lib/x-nix-vm-healthy";
  flake_folder = "/srv/git/x-nix-vm-flake";
in
{
  name = "x-nix-switch";

  nodes = {
    server =
      { nodes, pkgs, ... }:
      {
        imports = [ common.server ];
        environment.systemPackages = [ pkgs.git ];
        system.extraDependencies = [ nodes.agent.x-nix-vm.flake ];
        services.gitDaemon = {
          enable = true;
          exportAll = true;
          basePath = "/srv/git";
        };
        networking.firewall.allowedTCPPorts = [ 9418 ];
        services.x-nix.deployments.vm = {
          host = "agent";
          flake = "git+git://server/x-nix-vm-flake";
          configuration = "agent";
          host_health_commands = [ "healthy" ];
          health_period = "1s";
          health_timeout = "5s";
          confirm_timeout = "30s";
        };
      };

    agent =
      { config, pkgs, ... }:
      let
        v2 = config.specialisation.v2.configuration.system.build.toplevel;
        flake = pkgs.runCommand "x-nix-vm-flake" { } ''
          mkdir $out
          cat > $out/flake.nix <<'EOF'
          {
            outputs = { self }: {
              nixosConfigurations.agent.config.system.build.toplevel = derivation {
                name = "nixos-system-agent-v2";
                system = "${pkgs.stdenv.hostPlatform.system}";
                builder = "/bin/sh";
                # Not the shell's last command, so the shell outlives ln and holds the log open until it exits.
                args = [ "-c" "${pkgs.coreutils}/bin/ln -s ${v2} $out; exit $?" ];
              };
            };
          }
          EOF
          echo '{"nodes":{"root":{}},"root":"root","version":7}' > $out/flake.lock
        '';
      in
      {
        imports = [ common.agent ];

        options.x-nix-vm = {
          # Set in the specialisation, which must not hold the flake that names it.
          v2 = lib.mkOption { default = false; };
          flake = lib.mkOption { readOnly = true; default = flake; };
        };

        config = {
          services.x-nix-agent.switchCommands.healthCommands.healthy = "test -e ${healthy_file}";
          specialisation.v2.configuration = {
            x-nix-vm.v2 = true;
            environment.etc."x-nix-vm-version".text = "v2";
          };
          system.extraDependencies = lib.mkIf (!config.x-nix-vm.v2) [ flake ];
          nix.settings = {
            experimental-features = [ "nix-command" "flakes" ];
            # The link's builder runs coreutils from the VM's store, which a sandbox would hide; nothing is downloaded.
            sandbox = false;
            substituters = lib.mkForce [ ];
          };
          # The VM boots its kernel directly, so a switch has no boot loader to install.
          boot.loader.grub.enable = false;
          virtualisation.memorySize = 1536;
        };
      };
  };

  testScript =
    { nodes, ... }:
    ''
    import json

    def api(path, method="GET"):
        return json.loads(server.succeed(f"curl -sf -b /tmp/cookies -X {method} http://127.0.0.1:7720{path}"))

    def sign_in():
        server.succeed(
            "curl -sf -c /tmp/cookies -H 'content-type: application/json' "
            + "-d '{\"name\": \"admin\", \"password\": \"${common.password}\"}' http://127.0.0.1:7720/api/login"
        )

    # A switch takes the evaluated system, building the derivation the evaluation named, only while no newer
    # evaluation is due, as one is after each switch; otherwise it falls back to nixos-rebuild, which this flake's bare
    # system cannot serve.
    def evaluated(_):
        deployment = api("/api/deployments/vm")
        return deployment["evaluation"]["target"] is not None and not deployment["sync_pending"]

    def evaluate():
        api("/api/deployments/vm/refresh", "POST")
        retry(evaluated, timeout_seconds=180)

    def switch_and_wait():
        evaluate()
        before = [job["id"] for job in api("/api/jobs?deployment=vm&kind=switch")]
        api("/api/deployments/vm/actions/switch", "POST")
        def ended(_):
            jobs = [job for job in api("/api/jobs?deployment=vm&kind=switch") if job["id"] not in before]
            return len(jobs) > 0 and jobs[0]["state"] != "running"
        retry(ended, timeout_seconds=300)
        job = [job for job in api("/api/jobs?deployment=vm&kind=switch") if job["id"] not in before][0]
        job = api(f"/api/jobs/{job['id']}")
        assert "nixos-rebuild" not in job["output"], job["output"]
        return job

    def running(machine):
        return machine.succeed("readlink -f /run/current-system").strip()

    start_all()
    server.succeed(
        "mkdir -p /srv/git && cp -r ${nodes.agent.x-nix-vm.flake} ${flake_folder} && chmod -R u+w ${flake_folder} && cd ${flake_folder}"
        + " && git init -q -b main && git add -A"
        + " && git -c user.name=test -c user.email=test@example.org commit -q -m v2"
        + " && chown -R git:git ${flake_folder}"
    )
    server.wait_for_unit("git-daemon.service")
    server.wait_for_unit("x-nix.service")
    server.wait_for_open_port(7720)
    sign_in()
    server.wait_until_succeeds("curl -sf -b /tmp/cookies http://127.0.0.1:7720/api/agents | grep -q '\"host\":\"agent\",\"status\":{'", timeout=120)

    original = running(agent)
    # A switch's rollback resets the system profile, which a test VM boots without.
    agent.succeed(f"nix-env -p /nix/var/nix/profiles/system --set {original}")

    with subtest("the server evaluates the deployment's flake on its host"):
        evaluate()

    with subtest("a switch whose health check keeps failing is rolled back"):
        job = switch_and_wait()
        assert job["state"] == "failed", job
        assert "rolled-back" in job["output"], job["output"]
        assert running(agent) == original, "the host still runs the switched system"
        agent.fail("test -e /etc/x-nix-vm-version")

    with subtest("a switch whose health check passes is confirmed and kept"):
        agent.succeed("touch ${healthy_file}")
        job = switch_and_wait()
        assert job["state"] == "succeeded", job["output"]
        assert running(agent) != original
        assert agent.succeed("cat /etc/x-nix-vm-version").strip() == "v2"
  '';
}
