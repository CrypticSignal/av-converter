#!/usr/bin/env python3
"""Set or change a production password:

  python3 set_password.py           # video downloader (downloader-password.env)
  python3 set_password.py --visits  # /visits dashboard (visits-password.env)

Only password hashes are saved (never committed). If the matching production container is
running, it is restarted so the new password applies straight away.
"""
import argparse
import getpass
import hashlib
import os
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
COMPOSE = ['docker', 'compose', '-f', str(ROOT / 'docker/prod/docker-compose.yml')]


def write_secret_file(path: Path, content: str) -> None:
    # Readable only by you, as the file holds the password hash (and session secret for /visits).
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with open(fd, 'w') as output:
        output.write(content)


def restart_service(service: str) -> None:
    # Docker Compose reads env_file when creating the container, so restart a running one.
    try:
        running = subprocess.run(COMPOSE + ['ps', '--quiet', service], capture_output=True, text=True)
    except FileNotFoundError:  # No Docker, e.g. running locally without it.
        return
    if running.returncode == 0 and running.stdout.strip():
        subprocess.run(COMPOSE + ['up', '--detach', '--wait', service], check=True)
        print(f'Restarted {service} with the new password.')


def prompt_password(label: str) -> str:
    password = getpass.getpass(f'New {label} password: ')
    if not password:
        sys.exit('The password cannot be empty.')
    if getpass.getpass('Repeat it: ') != password:
        sys.exit('The passwords did not match.')
    return password


def hash_scrypt(password: str) -> str:
    salt = secrets.token_bytes(16)
    derived = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32)
    return f'scrypt${salt.hex()}${derived.hex()}'


def main() -> None:
    parser = argparse.ArgumentParser(description='Set or change a production password.')
    parser.add_argument(
        '--visits',
        action='store_true',
        help='Set the /visits dashboard password instead of the downloader password.',
    )
    args = parser.parse_args()

    if args.visits:
        password = prompt_password('/visits dashboard')
        password_hash = hash_scrypt(password)
        session_secret = secrets.token_hex(32)
        target = ROOT / 'visits-password.env'
        write_secret_file(
            target,
            f'VISITS_PASSWORD_HASH={password_hash}\nVISITS_SESSION_SECRET={session_secret}\n',
        )
        print(f'Saved the password hash in {target.name}.')
        restart_service('logging')
    else:
        password = prompt_password('downloader')
        digest = hashlib.sha256(password.encode()).hexdigest()
        target = ROOT / 'downloader-password.env'
        write_secret_file(target, f'DOWNLOADER_PASSWORD_SHA256={digest}\n')
        print(f'Saved the password hash in {target.name}.')
        restart_service('downloader')


if __name__ == '__main__':
    main()
