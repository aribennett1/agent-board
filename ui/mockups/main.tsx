import { createRoot } from "react-dom/client";
import "../src/styles.css";
import "./mock.css";
import { OptionA, OptionB, OptionC } from "./options";

const which = new URLSearchParams(window.location.search).get("o") ?? "a";
if (new URLSearchParams(window.location.search).get("theme") === "dark") document.documentElement.dataset.theme = "dark";
const View = { a: OptionA, b: OptionB, c: OptionC }[which] ?? OptionA;
createRoot(document.getElementById("root")!).render(<View />);
