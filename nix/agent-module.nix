self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.x-nix-agent;
  inherit (lib)
    literalExpression
    mkEnableOption
    mkIf
    mkOption
    types
    ;

  state_directory = "/var/lib/x-nix-agent";

  json = pkgs.formats.json { };

  sudo_rules = import ./sudo-rules.nix { inherit pkgs lib; };

  sudo_allow = import ./sudo-allow.nix { inherit lib; };

  runtime = import ./runtime.nix { inherit lib pkgs; };

  pull_file = json.generate "x-nix-agent-pull.json" {
    inherit (cfg.pull)
      remotes
      after
      interval
      configuration
      ;
    rebuild_args = cfg.pull.rebuildArgs;
    require_sudo = cfg.pull.requireSudo;
    allowed_signers = if cfg.pull.allowedSignersFile == null then null else toString cfg.pull.allowedSignersFile;
    allow_unsigned = cfg.pull.allowUnsigned;
    allow_rewind = cfg.pull.allowRewind;
  };

  # The agent's own scheduling, which each run's unit is given too unless runUnits.properties says otherwise.
  inherited_properties = [
    "Nice"
    "CPUSchedulingPolicy"
    "IOSchedulingClass"
    "IOSchedulingPriority"
    "OOMScoreAdjust"
    "UMask"
  ];

  run_unit_file = json.generate "x-nix-agent-run-unit.json" { inherit (cfg.runUnits) slice properties; };

  server_keys_file = json.generate "x-nix-agent-server-keys.json" cfg.serverPublicKeys;

  # The host's limits on what the server may have the agent evaluate, build and switch to; none when both are off.
  policy_active = cfg.allowedFlakes != [ ] || cfg.requireSignedCommits;
  policy_file = json.generate "x-nix-agent-policy.json" {
    allowed_flakes = cfg.allowedFlakes;
    require_signed_commits = cfg.requireSignedCommits;
    allowed_signers = if cfg.pull.allowedSignersFile == null then null else toString cfg.pull.allowedSignersFile;
    records = "${state_directory}/policy-records.json";
  };

  # Whether the agent dials this machine's own server, where no one else sits between them.
  dials_loopback = builtins.match "wss?://(localhost|127[.][0-9.]+|[[]::1[]])([:/].*)?" cfg.url != null;

  # Each post_switch command as a script of its own in the store, which the sudo rules allow by its exact path.
  post_switch_scripts = lib.mapAttrs (
    name: command: pkgs.writeShellScript "x-nix-post-switch-${name}" command
  ) cfg.switchCommands.postSwitch;

  # What the host declares for the agent, read from /etc so a switch that changes it runs the new system's own once activated.
  host_file = json.generate "x-nix-agent-host.json" {
    switch_commands =
      if cfg.switchCommands.enable then
        {
          pre_switch_checks = cfg.switchCommands.preSwitchChecks;
          health_commands = cfg.switchCommands.healthCommands;
          post_switch = lib.mapAttrs (_: toString) post_switch_scripts;
        }
      else
        null;
    units = lib.optional cfg.collectGarbage.enable gc_unit ++ cfg.hostUnits;
  };

  gc_unit = "x-nix-gc.service";

  # The names the server may give these commands by, which the agent checks too.
  command_names = lib.attrNames (
    cfg.switchCommands.preSwitchChecks // cfg.switchCommands.healthCommands // cfg.switchCommands.postSwitch
  );

  # systemd places the loaded key here, readable only by the service.
  credentials_directory = "/run/credentials/x-nix-agent.service";
in
{
  imports = [ ./watch-store.nix ];

  options.services.x-nix-agent = {
    enable = mkEnableOption "the X-Nix agent, which reads, builds and switches this host for an X-Nix server";

    package = mkOption {
      type = types.package;
      default = self.packages.${pkgs.stdenv.hostPlatform.system}.agent;
      defaultText = literalExpression "x-nix.packages.\${system}.agent";
      description = "The X-Nix agent package.";
    };

    url = mkOption {
      type = types.strMatching "wss?://.+";
      example = "wss://nix.example.org/api/agent";
      description = ''
        The server's agent endpoint. It must be `wss://`; `ws://` is only accepted to this machine.
        The server's certificate is checked against the system's CA bundle, so an internal CA in
        `security.pki.certificates` is trusted.
      '';
    };

    keyFile = mkOption {
      type = types.str;
      example = "/var/lib/x-nix-agent/key";
      description = ''
        File holding this host's unencrypted OpenSSH ed25519 private key, made with
        `ssh-keygen -t ed25519 -N "" -C x-nix-agent-<host>`; read at runtime, never copied to the
        store. The server declares its public line as the host's `agent_key` under `services.x-nix.hosts`.
      '';
    };

    serverPublicKeys = mkOption {
      type = types.listOf types.str;
      default = [ ];
      example = [ "ssh-ed25519 AAAA... x-nix-server" ];
      description = ''
        The OpenSSH public lines of the server keys the agent accepts, from the server's
        `serverKeyFile`, as the Provision page shows them. The agent then answers only a server that
        signs with one of them and refuses every unsigned message; list a new key beside the old one
        before the server switches to it. Public, so it may live in the store. Empty, the agent tells
        the server only by its TLS certificate.
      '';
    };

    allowedFlakes = mkOption {
      type = types.listOf types.str;
      default = [ ];
      example = [
        "github:example/nixos-config"
        "git+https://git.example.org/infra/"
      ];
      description = ''
        The flakes the server may have this agent evaluate, build and switch from, as flake reference prefixes. A
        prefix allows that repository at any commit, folder or attribute, and one ending in `/`, `:` or `?`
        everything after it. A switch then activates only a system the agent evaluated itself from an allowed flake,
        or one of the host's own generations, and refuses `--override-input` and the like. Empty allows any flake,
        as before. The agent enforces it, not the sudo rules, so it stops an admin or a misconfigured server, not a
        compromised server process; see the security section of the agents guide.
      '';
    };

    requireSignedCommits = mkOption {
      type = types.bool;
      default = false;
      description = ''
        Activate a system the server sends only from a commit signed by a key in `pull.allowedSignersFile`, as
        pull mode does. The agent fetches the commit with Git from the flake's repository, so a private repository
        needs Git access for the agent's user, and the flake must be a Git repository named at a commit. The agent
        refuses evaluations of unsigned commits too, so the page shows why.
      '';
    };

    host = mkOption {
      type = types.str;
      default = lib.toLower config.networking.hostName;
      defaultText = literalExpression "lib.toLower config.networking.hostName";
      description = "The host the agent logs in as, which must be its name in the server's config.";
    };

    path = mkOption {
      type = types.listOf (types.either types.package types.str);
      default = [ ];
      description = "Extra entries on the PATH of the commands the agent runs, such as a wrapper named by rebuild_bin.";
    };

    sudoRules = mkEnableOption ''
      the NOPASSWD sudo rules for every command the agent runs under `sudo -n` on this host, pull
      mode's switch included, as https://x-tech-laboratories.github.io/X-Nix/user/installing/#what-runs-as-root lists; turn them off only to write your own
    '' // { default = true; };

    sudoAllow = sudo_allow.options {
      runUnits = lib.mkEnableOption ''
        the rules that start and stop each long run's transient unit, `x-nix-run-<run id>.service`,
        running the agent's own runner as the agent's user; needed only with `runUnits.enable`
      '' // {
        default = cfg.runUnits.enable;
        defaultText = literalExpression "config.services.x-nix-agent.runUnits.enable";
      };
    };

    switchCommands = {
      enable = mkEnableOption ''
        running only this host's own switch commands, by the names the server's `host_pre_switch_checks`,
        `host_health_commands` and `host_post_switch` give, and none of the command text the server sends
      '' // {
        default = cfg.switchCommands.preSwitchChecks != { } || cfg.switchCommands.healthCommands != { } || cfg.switchCommands.postSwitch != { };
        defaultText = literalExpression "whether any switch command is declared";
      };

      preSwitchChecks = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = { boot-space = "test \"$(df --output=pcent /boot | tail -1 | tr -dc 0-9)\" -lt 90"; };
        description = "Shell commands run as the agent's user before a switch changes anything, by name; the first to fail refuses the switch.";
      };

      healthCommands = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = { sshd = "systemctl is-active --quiet sshd.service"; };
        description = "Shell commands run as the agent's user after a switch until they pass, by name; one still failing rolls the switch back.";
      };

      postSwitch = mkOption {
        type = types.attrsOf types.str;
        default = { };
        example = { phosh = "systemctl is-active -q phosh.service || systemctl restart phosh.service"; };
        description = "Shell commands run as root after a switch activates, by name, each as a script whose store path alone the sudo rules allow.";
      };
    };

    collectGarbage = {
      enable = mkEnableOption ''
        the `x-nix-gc.service` unit, which Collect Garbage starts with `systemctl start` in place of running
        `nix-collect-garbage` with the server's arguments
      '' // { default = true; };

      args = mkOption {
        type = types.listOf types.str;
        default =
          let
            options = builtins.filter (argument: argument != "") (lib.splitString " " config.nix.gc.options);
          in
          if options == [ ] then [ "--delete-older-than" "7d" ] else options;
        defaultText = literalExpression "config.nix.gc.options, or [ \"--delete-older-than\" \"7d\" ] when it is empty";
        description = "The arguments the unit runs `nix-collect-garbage` with.";
      };
    };

    hostUnits = mkOption {
      type = types.listOf (types.strMatching "[A-Za-z0-9@_.-]+[.]service");
      default = [ ];
      example = [ "attic-gc.service" ];
      description = ''
        Further systemd services of this host the server may start with `systemctl start`, such as a cache's
        `gc_unit`, each allowed by a sudo rule of its own.
      '';
    };

    runUnits = {
      enable = mkEnableOption ''
        running each long run as a transient systemd unit, `x-nix-run-<run id>.service`, so stopping
        a job stops every process it started; off, runs are process groups of the agent's
      '' // { default = true; };

      slice = mkOption {
        type = types.nullOr types.str;
        default = "nix-work.slice";
        description = "The slice the runs' units go in, whose limits they share; null for systemd's default, system.slice.";
      };

      properties = mkOption {
        type = types.attrsOf types.str;
        default = lib.mapAttrs (_: toString) (
          lib.filterAttrs (
            name: _: builtins.elem name inherited_properties
          ) config.systemd.services.x-nix-agent.serviceConfig
        );
        defaultText = literalExpression "the agent unit's Nice, CPUSchedulingPolicy, IOSchedulingClass, IOSchedulingPriority, OOMScoreAdjust and UMask";
        description = "Further properties of each run's unit, such as `OOMScoreAdjust`; a unit inherits none of the agent's.";
      };
    };

    pull = {
      enable = mkEnableOption ''
        pull mode: once the server has been unreachable for `after`, the agent asks `remotes` every
        `interval` and switches to a new revision with `nixos-rebuild switch --flake` on its own once
        it descends from the revision deployed last and its commit is signed by a key in
        `allowedSignersFile`, reporting each switch and each refusal to the server once it is back
      '';

      remotes = mkOption {
        type = types.listOf (
          types.submodule {
            options = {
              url = mkOption {
                type = types.strMatching "(git\\+)?(https|ssh|file)://.+";
                example = "https://github.com/example/nixos-config";
                description = "The flake's Git remote, over https://, ssh:// or file://, so it cannot be tampered with on the way.";
              };
              branch = mkOption {
                type = types.str;
                default = "main";
                description = "The branch to follow.";
              };
            };
          }
        );
        default = [ ];
        description = "The remotes asked in order, typically mirrors of one repository, so no single remote is a point of failure.";
      };

      after = mkOption {
        type = types.str;
        default = "15m";
        description = "How long the server must have been unreachable before the agent deploys on its own.";
      };

      interval = mkOption {
        type = types.str;
        default = "5m";
        description = "How often the remotes are asked while the server is unreachable.";
      };

      configuration = mkOption {
        type = types.str;
        default = cfg.host;
        defaultText = literalExpression "config.services.x-nix-agent.host";
        description = "The nixosConfigurations attribute to switch to.";
      };

      rebuildArgs = mkOption {
        type = types.listOf types.str;
        default = [ ];
        description = "Arguments after the switch.";
      };

      requireSudo = mkOption {
        type = types.bool;
        default = true;
        description = "Run the switch under `sudo -n`.";
      };

      allowedSignersFile = mkOption {
        type = types.nullOr (types.either types.path types.str);
        default = null;
        example = literalExpression ''
          pkgs.writeText "allowed_signers" "me@example.org ssh-ed25519 AAAA..."
        '';
        description = ''
          The keys a commit must be signed with before pull mode switches to it, in Git's allowed
          signers format (`gpg.ssh.allowedSignersFile`), so only SSH-signed commits pass. Public keys
          only, so it may live in the store.
        '';
      };

      allowUnsigned = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Switch to unsigned commits when no `allowedSignersFile` is given. Anyone who can push to a
          remote, or impersonate one while the server is unreachable, then gets root on this host.
        '';
      };

      allowRewind = mkOption {
        type = types.bool;
        default = false;
        description = ''
          Switch to a revision that does not descend from the one deployed last, such as an older
          commit or a branch whose history was rewritten. Anyone who can move the branch can then roll
          this host back to any commit an allowed signer once signed, with its old vulnerabilities.
          Turn it on only for as long as a rewritten branch needs it.
        '';
      };
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = !cfg.pull.enable || cfg.pull.remotes != [ ];
        message = "services.x-nix-agent.pull needs at least one remote.";
      }
      {
        assertion = !cfg.pull.enable || cfg.pull.allowedSignersFile != null || cfg.pull.allowUnsigned;
        message = "services.x-nix-agent.pull needs allowedSignersFile, the keys its commits are signed with, or allowUnsigned = true.";
      }
      {
        assertion = !cfg.requireSignedCommits || cfg.pull.allowedSignersFile != null;
        message = "services.x-nix-agent.requireSignedCommits needs pull.allowedSignersFile, the keys the commits are signed with.";
      }
      {
        assertion = builtins.all (name: builtins.match "[A-Za-z0-9_-]+" name != null) command_names;
        message = "services.x-nix-agent.switchCommands names its commands with letters, digits, - and _ only.";
      }
      {
        assertion = builtins.all (line: builtins.match "ssh-ed25519 [A-Za-z0-9+/]+={0,2}( .*)?" line != null) cfg.serverPublicKeys;
        message = "services.x-nix-agent.serverPublicKeys takes OpenSSH public lines such as \"ssh-ed25519 AAAA... x-nix-server\".";
      }
    ];

    warnings =
      lib.optional (cfg.pull.enable && cfg.pull.allowRewind) (
        "services.x-nix-agent.pull.allowRewind lets anyone who can move the branch roll this host back to an older "
        + "signed commit; turn it off once the rewritten branch is deployed."
      )
      # A server on this machine is reached over loopback, where its TLS certificate, or none, is enough.
      ++ lib.optional (cfg.serverPublicKeys == [ ] && !dials_loopback) (
        "services.x-nix-agent.serverPublicKeys is empty, so the agent tells the server only by its TLS certificate; "
        + "set it to the public line of the server's services.x-nix.serverKeyFile, which the Provision page shows."
      )
      ++ lib.optional (
        cfg.sudoRules
        && cfg.sudoAllow.runUnits
        && (config.users.users.x-nix-agent.uid == null || config.users.groups.x-nix-agent.gid == null)
      ) (
        "services.x-nix-agent.sudoAllow.runUnits is enabled without fixed users.users.x-nix-agent.uid and "
        + "users.groups.x-nix-agent.gid, so the systemd-run sudo rule accepts any non-root UID/GID; set fixed "
        + "uid and gid to pin transient run units strictly to x-nix-agent."
      );

    users = runtime.users {
      name = "x-nix-agent";
      home = state_directory;
      description = "X-Nix agent";
    };

    security.sudo.extraRules = mkIf cfg.sudoRules [
      (sudo_rules {
        user = "x-nix-agent";
        allow = cfg.sudoAllow;
        inherit state_directory;
        run_unit_properties = cfg.runUnits.properties;
        inherit (config.users.users.x-nix-agent) uid;
        inherit (config.users.groups.x-nix-agent) gid;
        sudo_package = config.security.sudo.package;
        boot_loader = sudo_allow.boot_loader config;
        post_switch_scripts = lib.attrValues post_switch_scripts;
        gc_unit = if cfg.collectGarbage.enable then gc_unit else null;
        host_units = cfg.hostUnits;
      })
    ];

    # The server's own post_switch text needs the shell rule only on a host that declares no commands of its own.
    services.x-nix-agent.sudoAllow.postSwitch = lib.mkDefault (!cfg.switchCommands.enable);
    # A server too old to start the unit still collects, with exactly the unit's arguments.
    services.x-nix-agent.sudoAllow.collectGarbageArgs = lib.mkIf cfg.collectGarbage.enable (lib.mkDefault cfg.collectGarbage.args);

    environment.etc."x-nix-agent/host.json".source = host_file;

    systemd.services.x-nix-gc = mkIf cfg.collectGarbage.enable {
      description = "Nix garbage collection for X-Nix";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = lib.escapeShellArgs ([ "${config.nix.package.out}/bin/nix-collect-garbage" ] ++ cfg.collectGarbage.args);
      };
    };

    # A switch's cache check asks the daemon, which would otherwise answer from a miss cached before the push for an hour.
    nix.settings.narinfo-cache-negative-ttl = lib.mkDefault 60;

    systemd.services.x-nix-agent = {
      description = "X-Nix agent";
      wantedBy = [ "multi-user.target" ];
      inherit (runtime.online) wants after;

      path = runtime.path ++ cfg.path;

      environment = {
        X_NIX_AGENT_URL = cfg.url;
        X_NIX_AGENT_HOST = cfg.host;
        X_NIX_AGENT_KEY_FILE = "${credentials_directory}/key";
        X_NIX_AGENT_STATE_DIR = state_directory;
        HOME = state_directory;
        # Node keeps its own CA list, so the system bundle, which holds security.pki.certificates, is added to it.
        NODE_EXTRA_CA_CERTS = "/etc/ssl/certs/ca-certificates.crt";
      }
      // lib.optionalAttrs (cfg.serverPublicKeys != [ ]) { X_NIX_AGENT_SERVER_KEYS_FILE = toString server_keys_file; }
      // lib.optionalAttrs cfg.pull.enable { X_NIX_AGENT_PULL_FILE = toString pull_file; }
      // lib.optionalAttrs policy_active { X_NIX_AGENT_POLICY_FILE = toString policy_file; }
      // lib.optionalAttrs cfg.runUnits.enable { X_NIX_AGENT_RUN_UNIT_FILE = toString run_unit_file; }
      // runtime.sudo_environment cfg;

      # Only RestrictRealtime sandboxes it, because sudo and every switch it runs inherit the unit's sandbox and must still write the system.
      serviceConfig = {
        ExecStart = lib.getExe cfg.package;
        User = "x-nix-agent";
        Group = "x-nix-agent";
        StateDirectory = "x-nix-agent";
        StateDirectoryMode = "0700";
        LoadCredential = [ "key:${cfg.keyFile}" ];
        Restart = "always";
        RestartSec = "5s";
        # A restart stops only the agent, so a switch run by a runner of an older agent, inside this unit, is not killed mid-activation.
        KillMode = "process";
        UMask = "0077";
        # Real-time scheduling is refused to the agent and everything it starts, which no switch, build or activation here asks for.
        RestrictRealtime = true;
      };
    };
  };
}
