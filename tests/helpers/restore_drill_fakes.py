"""Doubles for the restore drill tests: no Docker, no database, no network."""

from __future__ import annotations

import json
from collections.abc import Callable, Sequence
from types import SimpleNamespace
from typing import Any

_VALUE_FLAGS = frozenset(
    {
        "--pull",
        "--name",
        "--label",
        "--restart",
        "--memory",
        "--memory-swap",
        "--cpus",
        "--publish",
        "--volume",
        "--env",
    }
)


def completed(returncode: int = 0, stdout: str = "", stderr: str = "") -> Any:
    return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)


class FakeDocker:
    """A runner with the call shape of ``subprocess.run`` that models Docker."""

    def __init__(self) -> None:
        self.commands: list[list[str]] = []
        self.environments: list[dict[str, str]] = []
        self.containers: dict[str, dict[str, Any]] = {}
        self.volumes: dict[str, dict[str, Any]] = {}
        self.context_host = "npipe:////./pipe/dockerDesktopLinuxEngine"
        self.images_present = True
        self.published_host = "127.0.0.1"
        self.next_port = 40001
        self.exec_handler: Callable[[list[str]], Any] | None = None
        self.fail_removal_of: set[str] = set()
        self.running_others = ["a1", "b2"]

    def __call__(self, command: Sequence[str], **kwargs: Any) -> Any:
        arguments = list(command)[1:]
        self.commands.append(arguments)
        self.environments.append(dict(kwargs.get("env") or {}))
        head = arguments[0]
        handler = getattr(self, f"_{head.replace('-', '_')}", None)
        if handler is None:
            return completed(0)
        return handler(arguments)

    def _context(self, arguments: list[str]) -> Any:
        if arguments[1] == "show":
            return completed(stdout="desktop-linux\n")
        return completed(stdout=f"{self.context_host}\n")

    def _image(self, arguments: list[str]) -> Any:
        return completed(0 if self.images_present else 1, stderr="no such image")

    def _version(self, _arguments: list[str]) -> Any:
        return completed(stdout="29.0.0\n")

    def _ps(self, _arguments: list[str]) -> Any:
        return completed(stdout="\n".join(self.running_others) + "\n")

    def _volume(self, arguments: list[str]) -> Any:
        action, name = arguments[1], arguments[-1]
        if action == "create":
            self.volumes[name] = {"Name": name, "Labels": self._labels(arguments)}
            return completed()
        if action == "inspect":
            if name not in self.volumes:
                return completed(1, stderr="Error: no such volume: " + name)
            return completed(stdout=json.dumps([self.volumes[name]]))
        if action == "rm":
            if name in self.fail_removal_of:
                return completed(1, stderr="volume is in use")
            self.volumes.pop(name, None)
        return completed()

    @staticmethod
    def _labels(arguments: list[str]) -> dict[str, str]:
        labels: dict[str, str] = {}
        for index, item in enumerate(arguments[:-1]):
            if item == "--label":
                key, _, value = arguments[index + 1].partition("=")
                labels[key] = value
        return labels

    def _run(self, arguments: list[str]) -> Any:
        index = 2
        options: dict[str, list[str]] = {}
        labels = self._labels(arguments)
        while arguments[index].startswith("--"):
            flag = arguments[index]
            if flag in _VALUE_FLAGS:
                options.setdefault(flag, []).append(arguments[index + 1])
                index += 2
            else:
                index += 1
        name = options["--name"][0]
        port = self.next_port
        self.next_port += 1
        self.containers[name] = {
            "Name": "/" + name,
            "Config": {"Labels": labels, "Image": arguments[index]},
            "port": port,
        }
        return completed(stdout="f" * 64 + "\n")

    def _inspect(self, arguments: list[str]) -> Any:
        name = arguments[-1]
        if name not in self.containers:
            return completed(1, stderr="Error: No such container: " + name)
        document = {k: v for k, v in self.containers[name].items() if k != "port"}
        return completed(stdout=json.dumps([document]))

    def _port(self, arguments: list[str]) -> Any:
        container = self.containers[arguments[1]]
        return completed(stdout=f"{self.published_host}:{container['port']}\n")

    def _rm(self, arguments: list[str]) -> Any:
        name = arguments[-1]
        if name in self.fail_removal_of:
            return completed(1, stderr="removal in progress")
        self.containers.pop(name, None)
        return completed()

    def _exec(self, arguments: list[str]) -> Any:
        if self.exec_handler is not None:
            return self.exec_handler(arguments)
        return completed()

    def _logs(self, arguments: list[str]) -> Any:
        return completed(stdout=f"log tail of {arguments[-1]}")

    def labelled(self, name: str, labels: dict[str, str]) -> None:
        """Add a foreign container or volume that carries the given labels."""
        self.containers[name] = {
            "Name": "/" + name,
            "Config": {"Labels": labels, "Image": "foreign"},
            "port": 1,
        }
