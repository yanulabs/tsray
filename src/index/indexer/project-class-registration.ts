import ts from "typescript";
import {
  isDefaultExportNode,
  isExportedNode,
  pascalCase,
} from "../../util/source.js";
import path from "node:path";
import type { SymbolRegistrar } from "./project-symbols.js";
import {
  classApiSignature,
  classifyClass,
  isPublicMember,
  unwrapExpression,
} from "./symbol-utils.js";

export interface ClassRegistrationDeps {
  checker: ts.TypeChecker;
  registrar: SymbolRegistrar;
}

function registerConstructorMember(
  sourceFile: ts.SourceFile,
  member: ts.ConstructorDeclaration,
  className: string,
  classId: string,
  exported: boolean,
  deps: ClassRegistrationDeps
): void {
  const params = member.parameters
    .map((parameter) => parameter.getText(sourceFile))
    .join(", ");
  deps.registrar.register(
    sourceFile,
    member,
    "constructor",
    "method",
    className,
    exported && isPublicMember(member),
    false,
    null,
    `constructor(${params})`,
    0,
    classId
  );
}

function registerMethodMember(
  sourceFile: ts.SourceFile,
  member: ts.MethodDeclaration,
  name: string,
  className: string,
  classId: string,
  exported: boolean,
  seenMemberNames: Set<string>,
  deps: ClassRegistrationDeps
): void {
  const sigFromNode = deps.checker.getSignatureFromDeclaration(member);
  const signature = sigFromNode
    ? deps.checker.signatureToString(sigFromNode)
    : deps.checker.typeToString(deps.checker.getTypeAtLocation(member));
  seenMemberNames.add(name);
  deps.registrar.register(
    sourceFile,
    member,
    name,
    "method",
    className,
    exported && isPublicMember(member),
    false,
    null,
    signature,
    0,
    classId
  );
}

function registerPropertyMember(
  sourceFile: ts.SourceFile,
  member: ts.PropertyDeclaration,
  name: string,
  initializer: ts.Expression,
  className: string,
  classId: string,
  exported: boolean,
  seenMemberNames: Set<string>,
  deps: ClassRegistrationDeps
): void {
  const unwrapped = unwrapExpression(initializer);
  if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) return;
  const signature = deps.checker.typeToString(
    deps.checker.getTypeAtLocation(member)
  );
  seenMemberNames.add(name);
  deps.registrar.register(
    sourceFile,
    member,
    name,
    "method",
    className,
    exported && isPublicMember(member),
    false,
    null,
    signature,
    0,
    classId
  );
}

function registerAccessorMember(
  sourceFile: ts.SourceFile,
  member: ts.GetAccessorDeclaration | ts.SetAccessorDeclaration,
  baseName: string,
  className: string,
  classId: string,
  exported: boolean,
  seenMemberNames: Set<string>,
  deps: ClassRegistrationDeps
): void {
  const memberName = seenMemberNames.has(baseName)
    ? `${ts.isGetAccessorDeclaration(member) ? "get" : "set"}:${baseName}`
    : baseName;
  seenMemberNames.add(baseName);
  const sigFromNode = deps.checker.getSignatureFromDeclaration(member);
  const signature = sigFromNode
    ? deps.checker.signatureToString(sigFromNode)
    : deps.checker.typeToString(deps.checker.getTypeAtLocation(member));
  deps.registrar.register(
    sourceFile,
    member,
    memberName,
    "method",
    className,
    exported && isPublicMember(member),
    false,
    null,
    signature,
    0,
    classId
  );
}

export function registerClassMember(
  sourceFile: ts.SourceFile,
  member: ts.ClassElement,
  className: string,
  classId: string,
  classExported: boolean,
  seenMemberNames: Set<string>,
  deps: ClassRegistrationDeps
): void {
  if (ts.isConstructorDeclaration(member)) {
    if (member.body) {
      registerConstructorMember(
        sourceFile,
        member,
        className,
        classId,
        classExported,
        deps
      );
    }
    return;
  }
  if (ts.isMethodDeclaration(member)) {
    if (member.name && ts.isIdentifier(member.name)) {
      registerMethodMember(
        sourceFile,
        member,
        member.name.text,
        className,
        classId,
        classExported,
        seenMemberNames,
        deps
      );
    }
    return;
  }
  if (ts.isPropertyDeclaration(member)) {
    if (member.name && ts.isIdentifier(member.name) && member.initializer) {
      registerPropertyMember(
        sourceFile,
        member,
        member.name.text,
        member.initializer,
        className,
        classId,
        classExported,
        seenMemberNames,
        deps
      );
    }
    return;
  }
  if (
    ts.isGetAccessorDeclaration(member) ||
    ts.isSetAccessorDeclaration(member)
  ) {
    if (member.name && ts.isIdentifier(member.name) && member.body) {
      registerAccessorMember(
        sourceFile,
        member,
        member.name.text,
        className,
        classId,
        classExported,
        seenMemberNames,
        deps
      );
    }
  }
}

export function registerClassDeclaration(
  sourceFile: ts.SourceFile,
  statement: ts.ClassDeclaration,
  relative: string,
  deps: ClassRegistrationDeps
): void {
  const name = statement.name?.text ?? pascalCase(path.basename(relative));
  const classInfo = classifyClass(deps.checker, statement, sourceFile);
  const classId = deps.registrar.register(
    sourceFile,
    statement,
    name,
    classInfo.kind,
    null,
    isExportedNode(statement),
    isDefaultExportNode(statement),
    classInfo.propsType,
    classInfo.signature,
    statement.members.length,
    null,
    classApiSignature(statement, sourceFile)
  );
  const seenMemberNames = new Set<string>();
  const classExported = isExportedNode(statement);
  for (const member of statement.members) {
    registerClassMember(
      sourceFile,
      member,
      name,
      classId,
      classExported,
      seenMemberNames,
      deps
    );
  }
}
