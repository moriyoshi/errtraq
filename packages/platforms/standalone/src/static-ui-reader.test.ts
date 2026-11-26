import { uiFileReaderContract } from "@moriyoshi/errtraq-testing";
import { directoryUiReader } from "./static-ui.js";

uiFileReaderContract("standalone", directoryUiReader);
