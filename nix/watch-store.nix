{
  config,
  lib,
  pkgs,
  ...
}:
# Uploads every store path to an Attic cache the moment it lands in the host's store, so what a build realizes reaches
# the cache even when the build fails or is stopped before its target is pushed. Imported by both the server and the
# agent module, so any host that builds for a cache can run it.
let
  cfg = config.services.x-nix-watch-store;
  inherit (lib) mkEnableOption mkIf mkOption types;
in
{
  options.services.x-nix-watch-store = {
    enable = mkEnableOption "attic watch-store, pushing every new store path to an Attic cache as soon as it is built";

    package = mkOption {
      type = types.package;
      default = pkgs.attic-client;
      defaultText = lib.literalExpression "pkgs.attic-client";
      description = "The Attic client that runs watch-store.";
    };

    endpoint = mkOption {
      type = types.str;
      example = "https://attic.example/";
      description = "The Attic server's https address.";
    };

    cache = mkOption {
      type = types.str;
      example = "fleet";
      description = "The cache on that server every new path is pushed to.";
    };

    tokenFile = mkOption {
      type = types.str;
      example = "/run/secrets/attic-push-token";
      description = "A file holding an Attic token allowed to push to the cache; read through systemd credentials, never put in the store.";
    };

    jobs = mkOption {
      type = types.ints.positive;
      default = 5;
      description = "How many paths are uploaded at once.";
    };
  };

  config = mkIf cfg.enable {
    assertions = [
      {
        assertion = lib.hasPrefix "https://" cfg.endpoint;
        message = "services.x-nix-watch-store.endpoint must be an https:// address.";
      }
      {
        assertion = lib.hasPrefix "/" cfg.tokenFile && !lib.hasPrefix builtins.storeDir cfg.tokenFile;
        message = "services.x-nix-watch-store.tokenFile must be an absolute path outside the Nix store.";
      }
    ];

    systemd.services.x-nix-watch-store = {
      description = "Push every new store path to the Attic cache ${cfg.cache}";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" "nix-daemon.service" ];
      path = [ cfg.package ];
      # The client's config, token included, lives only in the unit's private runtime directory.
      environment.XDG_CONFIG_HOME = "/run/x-nix-watch-store";
      script = let
        escaped_endpoint = builtins.replaceStrings [ "\\" "\"" "\n" "\r" ] [ "\\\\" "\\\"" "" "" ] cfg.endpoint;
      in ''
        umask 077
        mkdir -p "$XDG_CONFIG_HOME/attic"
        token=$(tr -d '\r\n' < "$CREDENTIALS_DIRECTORY/token")
        token=''${token//\\/\\\\}
        token=''${token//\"/\\\"}
        printf 'default-server = "x-nix"\n\n[servers.x-nix]\nendpoint = "%s"\ntoken = "%s"\n' \
          ${lib.escapeShellArg escaped_endpoint} "$token" > "$XDG_CONFIG_HOME/attic/config.toml"
        exec attic watch-store --jobs ${toString cfg.jobs} ${lib.escapeShellArg "x-nix:${cfg.cache}"}
      '';
      serviceConfig = {
        DynamicUser = true;
        RuntimeDirectory = "x-nix-watch-store";
        RuntimeDirectoryMode = "0700";
        LoadCredential = "token:${cfg.tokenFile}";
        Restart = "always";
        RestartSec = 10;
        # Uploads yield to builds.
        Nice = 10;
        IOSchedulingClass = "idle";
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
      };
    };
  };
}
