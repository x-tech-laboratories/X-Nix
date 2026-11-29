{
  description = "X-Nix — a web portal for managing NixOS deployments";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    x-app.url = "github:x-tech-laboratories/X-App";
  };

  outputs = { self, nixpkgs, flake-utils, x-app }:
    let
      app = import ./app.nix;
    in
    flake-utils.lib.eachSystem [ "x86_64-linux" "aarch64-linux" ] (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
      in
      {
        packages.default = x-app.lib.package pkgs app;
        packages.agent = pkgs.callPackage ./agent-package.nix { };
        devShells.default = x-app.lib.shell pkgs app;
      }
    ) // {
      # X-Nix's own module rather than X-App's, since its server runs as its own user with sudo rules for the hosts it switches.
      nixosModules.default = import ./module.nix self;
      nixosModules.agent = import ./agent-module.nix self;
    };
}
