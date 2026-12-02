class Panedeck < Formula
  desc "Universal open-source display, Split PBP, cross-screen KVM & workstation console"
  homepage "https://panedeck.aklkbqx.com"
  version "3.5.0"
  license "MIT"

  on_macos do
    if Hardware::CPU.arm?
      url "https://github.com/aklkbqx/panedeck/releases/download/v#{version}/panedeck-v#{version}-darwin-arm64.tar.gz"
    else
      url "https://github.com/aklkbqx/panedeck/releases/download/v#{version}/panedeck-v#{version}-darwin-x86_64.tar.gz"
    end
  end

  on_linux do
    if Hardware::CPU.arm?
      url "https://github.com/aklkbqx/panedeck/releases/download/v#{version}/panedeck-v#{version}-linux-aarch64.tar.gz"
    else
      url "https://github.com/aklkbqx/panedeck/releases/download/v#{version}/panedeck-v#{version}-linux-x86_64.tar.gz"
    end
  end

  def install
    if (buildpath/"bin/panedeck").exist?
      bin.install "bin/panedeck"
      (libexec/"panedeck").install Dir["libexec/panedeck/*"]
    else
      libexec.install Dir["*"]
      bin.install_symlink libexec/"backend/native/panedeck-bin" => "panedeck"
    end
  end

  service do
    run [(libexec/"panedeck/panedeck-server").exist? ? libexec/"panedeck/panedeck-server" : opt_bin/"panedeck", "service"]
    keep_alive true
    working_dir (libexec/"panedeck").exist? ? libexec/"panedeck" : libexec
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/panedeck --version")
    system({ "PANEDECK_HW_SIM" => "1" }, bin/"panedeck", "status", "--direct", "--json")
  end
end
