#!/bin/bash
set -e

mkdir -p ~/.config/systemd/user/
mkdir -p ~/.config/autostart

cp stream-overlord.service ~/.config/systemd/user/

systemctl --user daemon-reload
systemctl --user enable stream-overlord

sudo apt install -y evtest alsa-utils curl liblgpio-dev build-essential liblgpio1

# music dependencies
sudo apt install -y \
    mpv \
    cava \
    ffmpeg \
    python3 \
    python3-pip \
    git \
    pulseaudio-utils \
    redis-server \
    playerctl mpv-mpris \
    zip unzip tar zstd

sudo systemctl enable --now redis-server

# yt-dlp
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux \
    -o /usr/local/bin/yt-dlp

sudo chmod +x /usr/local/bin/yt-dlp

# Python user-installed CLI PATH
PIP_PATH_LINE='export PATH="$HOME/.local/bin:$PATH"'

add_pip_path() {
    local file="$1"

    if [ ! -f "$file" ]; then
        echo "$file not present, skipping"
        return
    fi

    if ! grep -Fxq "$PIP_PATH_LINE" "$file"; then
        {
            echo
            echo "# Python user-installed CLI tools"
            echo "$PIP_PATH_LINE"
        } >> "$file"

        echo "Added Python PATH to $file"
    else
        echo "Python PATH already present in $file"
    fi
}

add_pip_path "$HOME/.bashrc"
add_pip_path "$HOME/.zshrc"

# Make streamrip available for THIS installer run.
# Do not source .zshrc here; Oh My Zsh rejects being loaded from bash.
export PATH="$HOME/.local/bin:$PATH"

# streamrip
python3 -m pip install --user --break-system-packages streamrip

export PATH="$HOME/.local/bin:$PATH"

if ! command -v rip >/dev/null 2>&1; then
    echo "streamrip installed, but rip was not found in PATH."
    echo "Expected location: $HOME/.local/bin/rip"
    echo "Current PATH: $PATH"
    exit 1
fi

echo "streamrip/rip found at: $(command -v rip)"

bash install_neopixel.sh
bash install_polkit.sh
bash install_systemctl_restart_sudo.sh streambottouch
bash install_redis_cache_only.sh
bash install_postgres.sh
bash install_mediamtx.sh
# Coral Edge TPU access for the webcam privacy blur (harmless without a Coral).
sudo bash install_coral_udev.sh "$USER"
bash migrateNode.sh