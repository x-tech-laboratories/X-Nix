# X-Nix as X-App's Nix lib builds it; the flake and shell.nix both read it.
{
  name = "x-nix";
  display_name = "X-Nix";
  env_prefix = "X_NIX";
  # Only what the build reads, so a change to the docs, the CI or these Nix files rebuilds nothing. The tests and the
  # .github scripts they test stay, as the build type-checks them; src/agent/node_modules is the agent's own, which
  # the package never reads.
  src = builtins.path {
    name = "source";
    path = ../.;
    filter =
      path: type:
      let
        relative = builtins.substring (builtins.stringLength (toString ../.) + 1) (-1) (toString path);
        top = builtins.head (builtins.match "([^/]*).*" relative);
      in
      (builtins.elem top [ "config" "src" "tests" "package.json" "package-lock.json" "tsconfig.json" ]
        || relative == ".github"
        || builtins.match "\\.github/scripts(/.*)?" relative != null)
      && relative != "src/agent/node_modules";
  };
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
