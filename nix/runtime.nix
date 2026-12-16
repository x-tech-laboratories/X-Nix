# What the server's and the agent's services share: the programs on their path, their system user and group, the
# network they wait for, and the file naming the sudo rules a run may use.
{ lib, pkgs }:
let
  sudo_allow = import ./sudo-allow.nix { inherit lib; };
in
{
  # The setuid sudo in /run/wrappers must come before the plain one in the system profile, which cannot raise privileges.
  path = [
    "/run/wrappers"
    "/run/current-system/sw"
    pkgs.git
    # Installs new hosts from the Provision page, logging in to them over SSH.
    pkgs.nixos-anywhere
    pkgs.openssh
    # An older server's Build all evaluates every target of a cache with it (cache_build_all).
    pkgs.nix-eval-jobs
    # Compares the derivations of two closures whose packages are the same, for the diff shown before a switch.
    pkgs.nix-diff
  ];

  # A system user with a group of its own name, as `users` takes them.
  users =
    {
      name,
      home,
      description,
      journal ? true,
    }:
    {
      users.${name} = {
        isSystemUser = true;
        group = name;
        # Reads the last garbage collection's outcome from the system journal when running an agent on this host.
        extraGroups = lib.optional journal "systemd-journal";
        inherit home description;
      };
      groups.${name} = { };
    };

  # The service starts once the network is up, as it dials or answers over it.
  online = {
    wants = [ "network-online.target" ];
    after = [ "network-online.target" ];
  };

  # The environment naming the sudo rule groups the module allows, when it writes sudo rules.
  sudo_environment =
    cfg: lib.optionalAttrs cfg.sudoRules { X_NIX_AGENT_SUDO_FILE = toString (sudo_allow.groups_file pkgs cfg.sudoAllow); };
}
