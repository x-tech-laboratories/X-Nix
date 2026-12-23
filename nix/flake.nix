{
  description = "X-Nix — a web portal for managing NixOS deployments";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
    x-app.url = "github:x-tech-laboratories/X-App";
  };

  outputs = { self, nixpkgs, flake-utils, x-app }:
    let
      app = import ./app.nix // { revision = self.rev or self.dirtyRev or null; };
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
      # The NixOS VM tests, on x86_64 only, where CI runs them with KVM.
      // nixpkgs.lib.optionalAttrs (system == "x86_64-linux") {
        checks = import ./tests { inherit pkgs self; };
      }
    ) // {
      # X-App's server module as the x-nix account, with X-Nix's flakes, deployments, hosts and sudo rules on top.
      nixosModules.default = {
        imports = [
          (x-app.lib.module self app)
          (import ./module.nix self)
        ];
      };
      nixosModules.agent = import ./agent-module.nix self;
    };
}
