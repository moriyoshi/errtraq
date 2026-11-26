import { uiFileReaderContract } from "@moriyoshi/errtraq-testing";
import { directoryUiReader } from "./ui-files.js";

uiFileReaderContract("aws-lambda", directoryUiReader);
