# The NixOS VM tests the flake's checks run: each boots small machines with X-Nix's modules and drives them as a person
# or an agent would, with no network beyond the machines themselves.
{ pkgs, self }:
let
  keys = import ./keys.nix { inherit pkgs; };
  common = import ./common.nix { inherit self keys; };
  test =
    file:
    pkgs.testers.runNixOSTest {
      imports = [ file ];
      _module.args = { inherit common keys; };
    };
in
{
  vm-agent = test ./agent.nix;
  vm-switch = test ./switch.nix;
}
