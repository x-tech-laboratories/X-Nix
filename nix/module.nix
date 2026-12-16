self:
{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.x-nix;
  inherit (lib)
    mkEnableOption
    mkIf
    mkOption
    types
    ;

  json = pkgs.formats.json { };

  sudo_rules = import ./sudo-rules.nix { inherit pkgs lib; };

  sudo_allow = import ./sudo-allow.nix { inherit lib; };

  runtime = import ./runtime.nix { inherit lib pkgs; };

  # systemd places each loaded secret here, readable only by the service.
  credentials_directory = "/run/credentials/x-nix.service";

  # Where install media is linked when this host's agent builds it, so the agent writes the links and the server reads and removes them.
  shared_media_directory = "/var/lib/x-nix-media";

  provisioning =
    if cfg.localAgent then cfg.provisioning else { media_root_dir = shared_media_directory; } // cfg.provisioning;

  state_directory = "/var/lib/x-nix";

  # A lifetime such as "12h" or "30d" in seconds, as the base app's config takes it; null for "never".
  seconds_of =
    text:
    let
      found = builtins.match "([0-9]+)([smhdw]?)" text;
      units = { "" = 1; s = 1; m = 60; h = 3600; d = 86400; w = 604800; };
    in
    if text == "never" then
      null
    else if found == null then
      throw "services.x-nix.signIn: '${text}' is not a lifetime such as 12h, 30d or never"
    else
      lib.toInt (builtins.elemAt found 0) * units.${builtins.elemAt found 1};

  token_seconds = seconds_of cfg.signIn.tokenLifetime;

  # X-Nix's own keys in X-App's config file, beside the database and backups folder X-App names: how long sign-ins last.
  settings = ({
    session_seconds = seconds_of cfg.signIn.sessionLifetime;
    remembered_seconds = seconds_of cfg.signIn.rememberedLifetime;
    token_days = if token_seconds == null then null else lib.max 1 (token_seconds / 86400);
  }
  # An operator switches and reboots hosts as root through their agents too, so the second factor starts with them.
  // lib.optionalAttrs cfg.signIn.adminSecondFactor { second_factor_from = "operator"; }
  // {
    hosts = lib.mapAttrsToList (id: settings: { inherit id; } // settings) cfg.hosts;
    flakes = lib.mapAttrsToList (id: settings: { inherit id; } // settings) cfg.flakes;
    deployments = lib.mapAttrsToList (id: settings: { inherit id; } // settings) cfg.deployments;
    caches = lib.mapAttrsToList (id: settings: { inherit id; } // settings) cfg.caches;
    inherit provisioning;
    inherit (cfg) fleet notifications tokens;
  });

  agent_enabled = config.services ? x-nix-agent && config.services.x-nix-agent.enable;

  # Every string in the settings written to the world-readable store, with where it sits and the setting it belongs to.
  config_strings =
    let
      walk =
        where: name: value:
        if builtins.isAttrs value then
          lib.concatLists (lib.mapAttrsToList (key: walk "${where}.${key}" key) value)
        else if builtins.isList value then
          lib.concatLists (lib.imap0 (index: walk "${where}.${toString index}" name) value)
        else if builtins.isString value then
          [ { inherit where name value; } ]
        else
          [ ];
    in
    lib.concatLists (
      lib.mapAttrsToList (key: walk "services.x-nix.${key}" key) {
        inherit (cfg)
          hosts
          flakes
          deployments
          caches
          provisioning
          fleet
          notifications
          tokens
          ;
      }
    );

  # The settings that name a file holding a secret, which must be a path rather than the secret itself.
  is_path_setting =
    name:
    lib.hasSuffix "_file" name
    || builtins.elem name [
      "push_ssh_key"
      "commit_signing_key"
      "ssh_key"
    ];

  # Where each string matching a test sits, for a message that never shows the value.
  places = test: map (entry: entry.where) (builtins.filter test config_strings);

  private_keys = places (
    entry:
    lib.hasInfix "PRIVATE KEY-----" entry.value
    || lib.hasInfix "AGE-SECRET-KEY-" entry.value
    || lib.hasInfix "-----BEGIN PGP PRIVATE" entry.value
  );

  inline_in_path_settings = places (
    entry:
    is_path_setting entry.name
    && (lib.hasInfix "\n" entry.value || (!lib.hasPrefix "/" entry.value && lib.hasInfix "=" entry.value))
  );

  relative_path_settings = places (
    entry: is_path_setting entry.name && !lib.hasPrefix "/" entry.value && !lib.hasInfix "=" entry.value
  );

  inline_secret_settings = places (
    entry:
    builtins.match "(.*_)?(token|password|passwd|secret|api_key|apikey|private_key|credentials?)" (lib.toLower entry.name) != null
  );

  # A URL carrying a password, a token-like query parameter, or a chat service's secret webhook path.
  secret_urls = places (
    entry:
    builtins.match "[A-Za-z][A-Za-z0-9+.-]*://[^/@ ]*:[^/@ ]+@.*" entry.value != null
    || builtins.match ".*://.*[?&](access_token|token|key|api_key|apikey|secret|sig|signature|password|auth)=[^&]+.*" (lib.toLower entry.value) != null
    || builtins.match "https?://(hooks\\.slack\\.com/|(discord|discordapp)\\.com/api/webhooks/|[^/]*\\.webhook\\.office\\.com/|chat\\.googleapis\\.com/).*" (lib.toLower entry.value) != null
  );

  # Webhook headers that carry credentials, which have no file form of their own.
  secret_headers = lib.concatLists (
    lib.imap0 (
      index: channel:
      map (header: "services.x-nix.notifications.${toString index}.headers.${header}") (
        builtins.filter (
          header: builtins.match ".*(authorization|cookie|token|key|secret|auth|password).*" (lib.toLower header) != null
        ) (builtins.attrNames (channel.headers or { }))
      )
    ) cfg.notifications
  );

  inline_apprise_urls = lib.concatLists (
    lib.imap0 (
      index: channel:
      lib.optional ((channel.type or null) == "apprise" && (channel.urls or [ ]) != [ ]) "services.x-nix.notifications.${toString index}.urls"
    ) cfg.notifications
  );

  # Whether the server listens only on this machine.
  listens_on_loopback = builtins.elem cfg.host [ "localhost" "::1" ] || lib.hasPrefix "127." cfg.host;

  # One warning naming every place a check found, or none.
  warn_about = places: text: lib.optional (places != [ ]) "${text}: ${lib.concatStringsSep ", " places}";
in
{
  imports = [
    ./watch-store.nix
    (lib.mkRenamedOptionModule [ "services" "x-nix" "passwordHashFile" ] [ "services" "x-nix" "adminsFile" ])
    (lib.mkRemovedOptionModule [ "services" "x-nix" "agents" ] "Set each host's agent_key under services.x-nix.hosts.")
    (lib.mkRemovedOptionModule [ "services" "x-nix" "wakeOnLan" ] "Set each host's wake_on_lan under services.x-nix.hosts.")
  ];

  options.services.x-nix = {

    serverName = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = "What the page calls this machine, and the host name its own agent answers to; the hostname when null.";
    };

    serverKeyFile = mkOption {
      type = types.nullOr types.str;
      default = null;
      example = lib.literalExpression "config.sops.secrets.x_nix_server_key.path";
      description = ''
        A file holding the server's unencrypted OpenSSH ed25519 private key, made with
        `ssh-keygen -t ed25519 -N "" -C x-nix-server`; read at runtime, never copied to the store.
        The server signs what it sends every agent with it, and an agent listing its public line in
        `services.x-nix-agent.serverPublicKeys` refuses anything it did not sign. Agents tell the
        server only by its TLS certificate when null.
      '';
    };

    flakes = mkOption {
      type = types.attrsOf json.type;
      default = { };
      example = lib.literalExpression ''
        {
          fleet = {
            url = "github:example/nixos-config";
            update_at = "02:00";
            push_ssh_key = "/var/lib/x-nix/deploy_key";
          };
        }
      '';
      description = "The flakes X-Nix reads and updates, by id, each with the settings listed at https://x-tech-laboratories.github.io/X-Nix/user/flakes/#settings; deployments and caches name one by its id in `flake`.";
    };

    deployments = mkOption {
      type = types.attrsOf json.type;
      default = { };
      example = lib.literalExpression ''
        {
          workstation = {
            flake = "fleet";
            configuration = "workstation";
            eval_interval = "6h";
          };
        }
      '';
      description = "The deployments to watch, by id, each with the settings listed at https://x-tech-laboratories.github.io/X-Nix/user/deployments/#settings.";
    };

    caches = mkOption {
      type = types.attrsOf json.type;
      default = { };
      example = lib.literalExpression ''
        {
          fleet = {
            flake = "github:example/nixos-config";
            configurations = [ "workstation" "server" ];
            cache_url = "https://attic.example/fleet";
          };
        }
      '';
      description = "The Attic caches to watch, by id, each with the settings listed at https://x-tech-laboratories.github.io/X-Nix/user/caches/#settings; ids are shared with flakes and deployments.";
    };

    hosts = mkOption {
      type = types.attrsOf json.type;
      default = { };
      example = lib.literalExpression ''
        {
          orbit = {
            agent_key = "ssh-ed25519 AAAA... x-nix-agent-orbit";
            gc.max_generation_age = "30d";
          };
          tide = {
            agent_key = "ssh-ed25519 AAAA... x-nix-agent-tide";
            wake_on_lan = "aa:bb:cc:dd:ee:ff";
          };
        }
      '';
      description = ''
        The machines X-Nix reaches, by the name their agent answers to, each with the settings listed at
        https://x-tech-laboratories.github.io/X-Nix/user/hosts/#settings: `agent_key`, the OpenSSH public key line of the key its `services.x-nix-agent.keyFile`
        holds, so only a host named here can dial in on `/api/agent`; `wake_on_lan`; `keep_awake`; `gc`;
        `boot` and `require_sudo`. A host a deployment names needs no entry of its own.
      '';
    };

    provisioning = mkOption {
      type = json.type;
      default = { };
      example = {
        ssh_key = "/var/lib/x-nix/install_key";
        agent_url = "wss://nix.example.org/api/agent";
        allowed_flakes = [ "github:example-org/" ];
      };
      description = ''
        How the Provision page installs new hosts and builds install media, with the settings listed at
        https://x-tech-laboratories.github.io/X-Nix/user/provisioning/#settings.
        Installs and media take only the flakes `flakes`, `deployments` and `caches` name, in any form of the same
        repository; `allowed_flakes` lists more flake references, or prefixes ending in `/` that allow every
        repository under them.
      '';
    };

    fleet = mkOption {
      type = json.type;
      default = { };
      example = {
        parallel = 2;
        stages = [
          "@canary"
          "@web"
        ];
      };
      description = "How fleet runs act on many deployments at once: `parallel`, `stages` and `sync_timeout`, as https://x-tech-laboratories.github.io/X-Nix/user/fleet/#settings lists.";
    };

    notifications = mkOption {
      type = types.listOf json.type;
      default = [ ];
      example = [
        {
          type = "ntfy";
          topic = "x-nix";
          token_file = "/var/lib/x-nix/ntfy-token";
        }
      ];
      description = ''
        Where X-Nix sends notifications, such as of a job running well past its time: `ntfy`, `webhook`
        or `apprise` channels with the settings listed at https://x-tech-laboratories.github.io/X-Nix/user/integrations/#notifications. A `*_file` secret must be readable by
        the x-nix user; an apprise channel needs `pkgs.apprise` in `path`.
      '';
    };

    tokens = mkOption {
      type = types.listOf json.type;
      default = [ ];
      example = [
        {
          name = "x-monitor";
          scope = "read";
          token_file = "/var/lib/x-nix-tokens/x-monitor";
        }
      ];
      description = ''
        Tokens declared here rather than made on the Account page, for another app such as a monitor: each has a
        `name`, the `read` scope (a read-only viewer) and its secret as `token_file`, a file the x-nix user can read,
        or `token_hash` (`sha256:<hex>`). They never expire, and changing the list restarts the server.
      '';
    };

    githubApp = {
      id = mkOption {
        type = types.nullOr (types.either types.ints.positive types.str);
        default = null;
        example = 1234567;
        description = ''
          The id of a GitHub App that already exists, which X-Nix reaches GitHub as: it mints installation
          tokens from it whenever it calls GitHub. Leave null to make the App on the page instead (Settings →
          GitHub), which keeps its key in the state folder. Needs `keyFile`.
        '';
      };

      keyFile = mkOption {
        type = types.nullOr types.str;
        default = null;
        example = lib.literalExpression "config.sops.secrets.x_nix_github_app_key.path";
        description = "The GitHub App's private key (`.pem`), read at runtime through systemd's credentials, never copied to the store.";
      };
    };

    webhookSecretFile = mkOption {
      type = types.nullOr types.str;
      default = null;
      description = ''
        A file holding the shared secret forges sign pushes to `/api/webhook` with, or send as a bearer
        token; read at runtime, never copied to the store. The webhook is off when null.
      '';
    };

    webhookDebounce = mkOption {
      type = types.str;
      default = "10s";
      description = "How long after the last push to a deployment its evaluation starts.";
    };

    headPoll = mkOption {
      type = types.str;
      default = "10s";
      example = "30s";
      description = ''
        How often the server asks GitHub, in one GraphQL query with its GitHub App's token, where the branches its
        flakes follow point: each github: flake's own branch and every GitHub input's branch. A flake whose branch
        moved is read at once, and an input that moved is updated at once or with the others every update_every.
        "off" never asks. Without a connected App it does nothing.
      '';
    };

    unknownSystem = mkOption {
      type = types.enum [ "hold" "replace" ];
      default = "hold";
      description = ''
        What an automatic switch does with a host running a system no revision of its flake names, such as one
        switched by hand from a checkout: "hold" leaves it alone until someone switches it once by hand, "replace"
        switches it to the target revision like any host behind.
      '';
    };

    historyRetention = mkOption {
      type = types.str;
      default = "180d";
      description = "How long finished jobs, builds, events and fleet runs are kept, or \"never\" to keep them all; the newest of each kind are kept whatever their age.";
    };

    path = mkOption {
      type = types.listOf (types.either types.package types.str);
      default = [ ];
      description = "Extra entries on the PATH of the commands X-Nix runs, such as a wrapper named by rebuild_bin.";
    };

    signIn = {
      sessionLifetime = mkOption {
        type = types.str;
        default = "12h";
        description = "How long a sign-in lasts without \"Keep me signed in\".";
      };

      rememberedLifetime = mkOption {
        type = types.str;
        default = "30d";
        description = "How long a sign-in with \"Keep me signed in\" lasts.";
      };

      tokenLifetime = mkOption {
        type = types.str;
        default = "90d";
        description = "The longest a new token lasts, in whole days, and how long one lasts unless made shorter; `never` for no limit.";
      };

      adminSecondFactor = mkOption {
        type = types.bool;
        default = true;
        description = "Have each admin and operator set up a second factor on their account page before they can change anything; until then they only read.";
      };
    };

    localAgent = mkOption {
      type = types.bool;
      default = false;
      description = ''
        Whether the server works on this host itself, as root through sudo rules, which leaves the server's
        unit unsandboxed and makes the process that answers the web effectively root: for development or a
        single host whose server only listens on loopback. A warning says so when it is combined with
        `openFirewall` or a `host` other than loopback. Off, this host is
        served by `services.x-nix-agent` like any other, dialling in on `ws://127.0.0.1:<port>/api/agent`
        with the key under its `hosts` entry, so the process that answers the web has no sudo and runs
        sandboxed. Secrets the jobs read, such as a flake's push key or a cache's token, must then be
        readable by the x-nix-agent user.
      '';
    };

    sudoRules = mkOption {
      type = types.bool;
      default = cfg.localAgent;
      defaultText = lib.literalExpression "config.services.x-nix.localAgent";
      description = ''
        Whether to add the NOPASSWD sudo rules for every command X-Nix runs under `sudo -n` on this host,
        as https://x-tech-laboratories.github.io/X-Nix/user/installing/#what-runs-as-root lists, which only the built-in agent of `localAgent` needs; turn them off only to
        write your own, such as for a rebuild_bin outside the system profile.
      '';
    };

    # The built-in agent runs no long run as a transient unit, so the server's rules never include those.
    sudoAllow = sudo_allow.options { };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = (cfg.githubApp.id == null) == (cfg.githubApp.keyFile == null);
        message = "services.x-nix.githubApp.id and services.x-nix.githubApp.keyFile go together: set both for an App that exists, or neither to make one on the page.";
      }
      {
        assertion = cfg.localAgent || agent_enabled;
        message = ''
          services.x-nix needs services.x-nix-agent on this host, with its key under services.x-nix.hosts,
          or services.x-nix.localAgent = true to work on this host from the server itself.
        '';
      }
      {
        assertion = private_keys == [ ];
        message = "services.x-nix settings are written to the world-readable Nix store, so they must not hold private key material; give a key's file path instead at ${lib.concatStringsSep ", " private_keys}.";
      }
      {
        assertion = inline_in_path_settings == [ ];
        message = "services.x-nix settings that name a secret's file must be a path, not the secret itself, as they are written to the world-readable Nix store: ${lib.concatStringsSep ", " inline_in_path_settings}.";
      }
    ];

    warnings =
      warn_about inline_secret_settings "services.x-nix settings are written to the world-readable Nix store; move these secrets into the setting's `_file` form"
      ++ warn_about secret_urls "services.x-nix settings are written to the world-readable Nix store; these URLs look like they carry a password or token, which belongs in a file instead, such as a notification's `url_file` or a flake's `access_tokens_file`"
      ++ warn_about inline_apprise_urls "services.x-nix settings are written to the world-readable Nix store, and apprise URLs usually carry credentials; list them in `urls_file` instead"
      ++ warn_about secret_headers "services.x-nix settings are written to the world-readable Nix store; these webhook headers look like credentials, which belong in `bearer_token_file` or the URL's `url_file`"
      ++ warn_about relative_path_settings "services.x-nix settings that name a secret's file should be absolute paths"
      ++ lib.optional (cfg.localAgent && (cfg.openFirewall || !listens_on_loopback)) (
        "services.x-nix.localAgent runs the server unsandboxed with NOPASSWD sudo rules, so the process that answers "
        + "the web is effectively root, and it is reachable from other machines here (openFirewall or a host other "
        + "than loopback). Use localAgent only for development or a single host behind a loopback-only reverse proxy; "
        + "otherwise turn it off and serve this host with services.x-nix-agent."
      );

    # Media links are made by the agent and removed by the server, so both may write the folder, the default one or the
    # one provisioning.media_root_dir names; it must exist before the server starts, as its ReadWritePaths names it.
    systemd.tmpfiles.settings."X-Nix media" = mkIf (!cfg.localAgent) {
      ${provisioning.media_root_dir}.d = {
        user = "x-nix-agent";
        group = "x-nix";
        mode = "0770";
      };
    };

    users = runtime.users {
      name = "x-nix";
      home = "/var/lib/x-nix";
      description = "X-Nix";
      journal = cfg.localAgent;
    };

    services.x-nix = {
      inherit settings;
      user = "x-nix";
      # With the built-in agent it is left unsandboxed, because sudo inherits the unit's sandbox and a switch run under it
      # could not write the system; without it the server runs no command as root and is kept to its own state.
      sandbox = !cfg.localAgent;
    };

    # X-App's module runs the server; X-Nix adds its runtime, its own settings and secrets, and the sandbox's extras.
    systemd.services.x-nix = {
      inherit (runtime.online) wants after;
      path = lib.optionals cfg.localAgent runtime.path ++ cfg.path;
      environment = {
        HOME = state_directory;
        X_NIX_WEBHOOK_DEBOUNCE = cfg.webhookDebounce;
        X_NIX_HEAD_POLL = cfg.headPoll;
        X_NIX_UNKNOWN_SYSTEM = cfg.unknownSystem;
        X_NIX_HISTORY_RETENTION = cfg.historyRetention;
        X_NIX_LOCAL_AGENT = if cfg.localAgent then "yes" else "no";
      }
      // lib.optionalAttrs (cfg.serverName != null) { X_NIX_SERVER_NAME = cfg.serverName; }
      // lib.optionalAttrs (cfg.webhookSecretFile != null) {
        X_NIX_WEBHOOK_SECRET_FILE = "${credentials_directory}/webhook-secret";
      }
      // lib.optionalAttrs (cfg.serverKeyFile != null) {
        X_NIX_SERVER_KEY_FILE = "${credentials_directory}/server-key";
      }
      // lib.optionalAttrs (cfg.githubApp.id != null) {
        X_NIX_GITHUB_APP_ID = toString cfg.githubApp.id;
        X_NIX_GITHUB_APP_KEY_FILE = "${credentials_directory}/github-app-key";
      }
      // runtime.sudo_environment cfg;
      serviceConfig =
        lib.optionalAttrs (!cfg.localAgent) {
          PrivateTmp = true;
          ReadWritePaths = [ provisioning.media_root_dir ];
          RestrictSUIDSGID = true;
          # The server only listens, answers its agents and sends Wake-on-LAN packets over UDP; netlink is how Node and
          # the C library list the network interfaces.
          RestrictAddressFamilies = [ "AF_NETLINK" ];
          # A call outside the usual service set fails with EPERM rather than killing the server, so Node falls back.
          SystemCallErrorNumber = "EPERM";
          ProtectProc = "invisible";
          RemoveIPC = true;
          PrivateIPC = true;
        }
        // {
          LoadCredential =
            lib.optional (cfg.webhookSecretFile != null) "webhook-secret:${cfg.webhookSecretFile}"
            ++ lib.optional (cfg.serverKeyFile != null) "server-key:${cfg.serverKeyFile}"
            ++ lib.optional (cfg.githubApp.id != null) "github-app-key:${cfg.githubApp.keyFile}";
          # The server reads its config file again on SIGHUP, applying what changes without a restart.
          ExecReload = "${pkgs.coreutils}/bin/kill -HUP $MAINPID";
          # A restart stops only the server, so a running switch carries on and is followed again from its output.
          KillMode = "process";
        };
    };

    security.sudo.extraRules = mkIf cfg.sudoRules [
      (sudo_rules {
        user = "x-nix";
        allow = cfg.sudoAllow;
        sudo_package = config.security.sudo.package;
        boot_loader = sudo_allow.boot_loader config;
      })
    ];

    # A switch's cache check asks the daemon, which would otherwise answer from a miss cached before the push for an hour.
    nix.settings.narinfo-cache-negative-ttl = lib.mkDefault 60;

  };
}
