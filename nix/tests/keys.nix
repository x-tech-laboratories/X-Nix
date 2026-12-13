# Throwaway keys for the VM tests, made fresh at build time so none is kept in the repository: each agent's key, the
# server's signing key, and a self-signed TLS certificate for the name `server`, which the agents trust.
{ pkgs }:
let
  made =
    pkgs.runCommand "x-nix-vm-test-keys"
      {
        nativeBuildInputs = [
          pkgs.openssh
          pkgs.openssl
        ];
      }
      ''
        mkdir $out
        for name in server-agent agent server-key; do
          ssh-keygen -q -t ed25519 -N "" -C "x-nix-$name" -f "$out/$name"
        done
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
          -subj /CN=server -addext subjectAltName=DNS:server \
          -keyout "$out/tls.key" -out "$out/tls.crt" 2>/dev/null
      '';
  # The public lines are read back at evaluation, as the server's settings name each agent's.
  public = name: pkgs.lib.removeSuffix "\n" (builtins.readFile "${made}/${name}.pub");
in
{
  private = name: "${made}/${name}";
  inherit public;
  tls_certificate = "${made}/tls.crt";
  tls_key = "${made}/tls.key";
}
