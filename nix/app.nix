# X-Nix as X-App's Nix lib builds it; the flake and shell.nix both read it.
{
  name = "x-nix";
  display_name = "X-Nix";
  env_prefix = "X_NIX";
  src = ../.;
  description = "A web portal for managing NixOS deployments";
  module_description = "a web portal for managing NixOS deployments";
  port = 7720;
  database_file = "x-nix.sqlite";
  sync_example = "https://nix.example.org/api/";
  # The server runs the built-in agent's operations when it works on its own host.
  sources = [ "src/agent" ];
  # A server only; no desktop or phone app.
  desktop = false;
}
