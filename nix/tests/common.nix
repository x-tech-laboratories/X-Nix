# The machines the VM tests share: `server` runs X-Nix behind TLS with its own agent over loopback, as the modules
# recommend, and `agent` is another host whose agent dials the server over wss://.
{ self, keys }:
{
  # The password the tests sign in with; its hash below was made with `npm run hash-password`.
  password = "vm-test-password";

  server =
    { pkgs, ... }:
    {
      imports = [
        self.nixosModules.default
        self.nixosModules.agent
      ];

      services.x-nix = {
        enable = true;
        serverName = "server";
        passwordHashFile = toString (
          pkgs.writeText "x-nix-vm-test-accounts" ''
            admin:scrypt$ee8612daa56a6138b8285cbfaa75fbd4$529f689fc0664b3c73b9a14dbd8ad9efbaf250f5e415ba520c4e5411bfa871132b70244be85e46eec963c974d44beb61ef49fa448ed4ae3184f41bdb66e28d4f
          ''
        );
        serverKeyFile = keys.private "server-key";
        # The tests act as the owner, who has set up no second factor.
        signIn.adminSecondFactor = false;
        hosts = {
          server.agent_key = keys.public "server-agent";
          agent.agent_key = keys.public "agent";
        };
      };

      services.x-nix-agent = {
        enable = true;
        host = "server";
        url = "ws://127.0.0.1:7720/api/agent";
        keyFile = keys.private "server-agent";
      };

      # Other hosts' agents reach the server over TLS, as they must.
      services.nginx = {
        enable = true;
        virtualHosts.server = {
          onlySSL = true;
          sslCertificate = keys.tls_certificate;
          sslCertificateKey = keys.tls_key;
          locations."/" = {
            proxyPass = "http://127.0.0.1:7720";
            proxyWebsockets = true;
          };
        };
      };
      networking.firewall.allowedTCPPorts = [ 443 ];

      virtualisation.memorySize = 2048;
    };

  agent =
    { ... }:
    {
      imports = [ self.nixosModules.agent ];

      services.x-nix-agent = {
        enable = true;
        url = "wss://server/api/agent";
        keyFile = keys.private "agent";
        serverPublicKeys = [ (keys.public "server-key") ];
      };

      security.pki.certificateFiles = [ keys.tls_certificate ];
    };
}
